// @vitest-environment jsdom

import {
  forgetRecentReplacements,
  latchSensitiveInput,
  latchSensitiveReplacements,
  PASSWORD_STAMP_ATTRIBUTE,
  SENSITIVE_INPUT_SELECTOR,
} from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachShadowHandleCount, installSensitiveStamp } from './sensitive-stamp';

afterEach(() => {
  forgetRecentReplacements(); // the cleanup below removes password fields: that must not bleed into the next test's swap
  document.body.innerHTML = '';
});

const input = (html: string): HTMLInputElement => {
  document.body.innerHTML = html;
  return document.querySelector('input') as HTMLInputElement;
};
const stamped = (el: Element) => el.hasAttribute(PASSWORD_STAMP_ATTRIBUTE);
/** Let the microtask checkpoint deliver the observer's records. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('installSensitiveStamp (real DOM + real MutationObserver)', () => {
  it('stamps a field flipped password -> text, which the shared selector then matches', async () => {
    const el = input('<input type="password" value="x">');
    const stamp = installSensitiveStamp();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    expect(el.getAttribute(PASSWORD_STAMP_ATTRIBUTE)).toBe('true'); // the value rrweb itself writes
    expect(el.matches(SENSITIVE_INPUT_SELECTOR)).toBe(true);
    stamp.stop();
  });

  it('drain stamps a flip the observer has not delivered yet (the checkout race)', () => {
    const el = input('<input type="password">');
    const stamp = installSensitiveStamp();
    el.type = 'text';
    expect(stamped(el)).toBe(false); // nothing delivered in this task
    stamp.drain();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('survives text -> password -> text', async () => {
    const el = input('<input type="text">');
    const stamp = installSensitiveStamp();
    el.type = 'password';
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('keeps the stamp on a detached and re-inserted element', async () => {
    const el = input('<input type="password">');
    const stamp = installSensitiveStamp();
    el.type = 'text';
    await settle();
    el.remove();
    document.body.append(el);
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('stamps a revealed field even when it carries `.bugsee-show` (replay has no input opt-out: fail closed)', async () => {
    const el = input('<input type="password" class="bugsee-show">');
    const stamp = installSensitiveStamp();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it.each([
    ['a benign field', '<input type="text">', 'search'],
    ['another attribute', '<input type="text" class="a">', null],
  ])('does not stamp %s', async (_n, html, nextType) => {
    const el = input(html);
    const stamp = installSensitiveStamp();
    if (nextType === null) el.className = 'b';
    else el.type = nextType;
    await settle();
    expect(stamped(el)).toBe(false);
    stamp.stop();
  });

  it('stop stamps a flip recorded but not yet delivered, then disconnects (nothing is discarded with the observer)', () => {
    const el = input('<input type="tel">');
    const stamp = installSensitiveStamp();
    el.type = 'text';
    stamp.stop();
    expect(stamped(el)).toBe(true);
  });

  it('stop still disconnects when the observer cannot be drained', () => {
    const disconnect = vi.fn();
    class Stuck {
      observe() {}
      disconnect = disconnect;
      takeRecords(): never {
        throw new Error('host');
      }
    }
    const s = installSensitiveStamp({ target: {}, observer: Stuck as never });
    expect(() => s.stop()).not.toThrow();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('stop disconnects: a later flip is not stamped', async () => {
    const el = input('<input type="password">');
    const stamp = installSensitiveStamp();
    stamp.stop();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(false);
  });

  it('stamps the input that REPLACES a secret one, so rrweb masks it too (#773)', async () => {
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    await settle(); // the insertion batch itself carries no removal
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    swapped.type = 'text';
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    await settle();
    expect(stamped(swapped)).toBe(true);
    expect(swapped.matches(SENSITIVE_INPUT_SELECTOR)).toBe(true);
    stamp.stop();
  });

  it('stamps the replacement although ANOTHER observer (the browser latch watch) latched it first (#773)', async () => {
    // the browser SDK's watch starts at launch, replay's stamp lazily after it: its callback runs first on the same batch
    const first = new MutationObserver((records) => latchSensitiveReplacements(records as never));
    first.observe(document, { childList: true, subtree: true });
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    await settle();
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    swapped.type = 'text';
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    await settle();
    first.disconnect();
    expect(stamped(swapped)).toBe(true);
    stamp.stop();
  });

  it('stamps the input in the OPEN shadow root of a replacement custom element (#803 item 4)', async () => {
    const stamp = installSensitiveStamp();
    const mount = (type: string): HTMLElement => {
      const host = document.createElement('div');
      host.attachShadow({ mode: 'open' }).innerHTML = `<input type="${type}">`;
      return host;
    };
    document.body.innerHTML = '<div id="row"></div>';
    const row = document.getElementById('row') as HTMLElement;
    const old = mount('password');
    row.append(old);
    await settle();
    old.remove();
    const next = mount('text');
    row.append(next);
    await settle();
    expect(stamped((next.shadowRoot as ShadowRoot).querySelector('input') as Element)).toBe(true);
    stamp.stop();
  });

  it('stamps an ADD-FIRST swap although the browser watch latched it in the removal batch (#773)', async () => {
    const first = new MutationObserver((records) => latchSensitiveReplacements(records as never));
    first.observe(document, { childList: true, subtree: true });
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="password" id="old"></div>';
    await settle();
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    swapped.type = 'text';
    row.append(swapped); // the animated swap: the new field is inserted first ...
    await settle();
    (document.getElementById('old') as Element).remove(); // ... and the old one leaves a task later
    await settle();
    first.disconnect();
    expect(stamped(swapped)).toBe(true);
    stamp.stop();
  });

  it('writes the stamp ONCE: the replacement handed back on every call of its window is not re-stamped (#803 item 1)', async () => {
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    await settle();
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    const write = vi.spyOn(swapped, 'setAttribute');
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    row.append(document.createElement('span')); // another batch inside the window: the replacement is handed back again
    await settle();
    stamp.drain();
    expect(write).toHaveBeenCalledTimes(1);
    expect(stamped(swapped)).toBe(true);
    stamp.stop();
  });

  it('stamps a replacement whose getAttribute throws (an unreadable stamp is not taken for stamped)', () => {
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    vi.spyOn(swapped, 'getAttribute').mockImplementation(() => {
      throw new Error('patched');
    });
    const write = vi.spyOn(swapped, 'setAttribute');
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    stamp.drain();
    expect(write).toHaveBeenCalledWith(PASSWORD_STAMP_ATTRIBUTE, 'true');
    stamp.stop();
  });

  it('does not stamp the replacement of a field that was never secret', async () => {
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="text"></div>';
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    await settle();
    expect(stamped(swapped)).toBe(false);
    stamp.stop();
  });

  it('a replacement whose setAttribute throws costs only its own stamp', () => {
    const stamp = installSensitiveStamp();
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    vi.spyOn(swapped, 'setAttribute').mockImplementation(() => {
      throw new Error('frozen');
    });
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    expect(() => stamp.drain()).not.toThrow();
    stamp.stop();
  });

  it('a node whose setAttribute throws costs only its own stamp, never the batch', () => {
    const bad = input('<input type="password">');
    const good = document.createElement('input');
    good.type = 'password';
    document.body.append(good);
    const stamp = installSensitiveStamp();
    vi.spyOn(bad, 'setAttribute').mockImplementation(() => {
      throw new Error('frozen');
    });
    bad.type = 'text';
    good.type = 'text';
    expect(() => stamp.drain()).not.toThrow();
    expect(stamped(good)).toBe(true);
    stamp.stop();
  });
});

describe('installSensitiveStamp seams', () => {
  it('is inert (never throws) without a document', () => {
    vi.stubGlobal('document', undefined);
    const s = installSensitiveStamp();
    expect(() => {
      s.drain();
      s.stop();
    }).not.toThrow();
    vi.unstubAllGlobals();
  });

  it('is inert without a MutationObserver', () => {
    vi.stubGlobal('MutationObserver', undefined);
    const s = installSensitiveStamp();
    expect(() => {
      s.drain();
      s.stop();
    }).not.toThrow();
    vi.unstubAllGlobals();
  });

  it('is inert when the observer cannot be built', () => {
    class Boom {
      constructor() {
        throw new Error('no');
      }
    }
    const s = installSensitiveStamp({ target: {}, observer: Boom as never });
    expect(() => {
      s.drain();
      s.stop();
    }).not.toThrow();
  });

  it('drain survives an observer that cannot be drained', () => {
    class Stuck {
      observe() {}
      disconnect() {}
      takeRecords(): never {
        throw new Error('host');
      }
    }
    const s = installSensitiveStamp({ target: {}, observer: Stuck as never });
    expect(() => s.drain()).not.toThrow();
  });
});

// #782: what the observer cannot see, the stamp reaches through the latch another source already holds.
describe('a reveal the stamp observer was not running for (#782 gap 1)', () => {
  it('a field the latch holds, revealed before the stamp started, is stamped at the start, before any snapshot', () => {
    const el = input('<input type="text" class="bugsee-unmask" value="x">'); // already revealed: text now
    latchSensitiveInput(el); // what the browser watch did when it saw the flip, long before replay's chunk loaded
    expect(stamped(el)).toBe(false);
    const stamp = installSensitiveStamp();
    expect(stamped(el)).toBe(true); // synchronous: the first snapshot reads the stamp
    stamp.stop();
  });

  it('a reveal between a stop and the next start is stamped by the next start', () => {
    const el = input('<input type="tel">');
    const first = installSensitiveStamp();
    first.stop();
    el.type = 'text'; // nobody here observes this...
    latchSensitiveInput(el); // ...the browser watch does
    const second = installSensitiveStamp();
    expect(stamped(el)).toBe(true);
    second.stop();
  });

  it('a field nothing latched is not stamped (nothing says it was a secret)', () => {
    const el = input('<input type="text">');
    installSensitiveStamp().stop();
    expect(stamped(el)).toBe(false);
  });

  it('an input that cannot be asked about costs only itself', () => {
    const el = input('<input type="text"><input type="text" id="b">');
    const other = document.getElementById('b') as HTMLInputElement;
    latchSensitiveInput(other);
    Object.defineProperty(el, 'getAttribute', {
      get() {
        throw new Error('hostile');
      },
    });
    const stamp = installSensitiveStamp();
    expect(stamped(other)).toBe(true);
    stamp.stop();
  });
});

describe('a latched `.bugsee-show` field (replay has no input opt-out)', () => {
  it('is stamped at the start although the browser sources release it', () => {
    const el = input('<input type="text" class="bugsee-show bugsee-unmask">');
    latchSensitiveInput(el);
    const stamp = installSensitiveStamp();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('and when it arrives in the document', () => {
    const stamp = installSensitiveStamp();
    const el = document.createElement('input');
    el.className = 'bugsee-show';
    latchSensitiveInput(el);
    document.body.append(el);
    stamp.drain();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });
});

describe('rescan (a restart: roots the observer could not see)', () => {
  it('reaches a shadow root attached AFTER its host was added, and stamps what the latch holds in it', () => {
    const native = Element.prototype.attachShadow; // captured before the stamp wraps it: a root the wrapper never hears of
    const stamp = installSensitiveStamp();
    const h = document.createElement('div');
    document.body.append(h);
    stamp.drain(); // the host is added: it had no shadow root yet
    const root = native.call(h, { mode: 'open' }) as ShadowRoot;
    root.innerHTML = '<input type="text">';
    const el = root.querySelector('input') as HTMLInputElement;
    latchSensitiveInput(el);
    expect(stamped(el)).toBe(false);
    stamp.rescan();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('an inert stamp (an observer that cannot be built) rescans nothing and never throws', () => {
    const Broken = class {
      constructor() {
        throw new Error('no observer');
      }
    };
    expect(() =>
      installSensitiveStamp({ target: {}, observer: Broken as never }).rescan(),
    ).not.toThrow();
  });
});

describe('open shadow roots and frames (#782 gap 2)', () => {
  it('a frame whose document is REPLACED by navigation is reached again on `load`', async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const stamp = installSensitiveStamp();
    const next = document.implementation.createHTMLDocument('next');
    next.body.innerHTML = '<input type="tel">';
    Object.defineProperty(frame, 'contentDocument', { value: next, configurable: true });
    frame.dispatchEvent(new Event('load'));
    const el = next.querySelector('input') as HTMLInputElement;
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('a frame that went cross-origin (contentDocument throws, or is null) on load costs nothing', () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const stamp = installSensitiveStamp();
    Object.defineProperty(frame, 'contentDocument', {
      get() {
        throw new Error('cross-origin');
      },
      configurable: true,
    });
    expect(() => frame.dispatchEvent(new Event('load'))).not.toThrow();
    Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
    expect(() => frame.dispatchEvent(new Event('load'))).not.toThrow();
    stamp.stop();
  });

  it('a <frame> element is hooked the same way', () => {
    const frame = document.createElement('frame');
    document.body.append(frame);
    const add = vi.spyOn(frame, 'addEventListener');
    const stamp = installSensitiveStamp();
    expect(add.mock.calls.filter((c) => c[0] === 'load')).toHaveLength(1);
    stamp.stop();
  });

  it('a frame is hooked once however often it is reached, and after stop a load does nothing', async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const add = vi.spyOn(frame, 'addEventListener');
    const stamp = installSensitiveStamp();
    stamp.rescan();
    stamp.rescan();
    expect(add.mock.calls.filter((c) => c[0] === 'load')).toHaveLength(1);
    stamp.stop();
    const next = document.implementation.createHTMLDocument('next');
    next.body.innerHTML = '<input type="tel">';
    Object.defineProperty(frame, 'contentDocument', { value: next, configurable: true });
    frame.dispatchEvent(new Event('load'));
    const el = next.querySelector('input') as HTMLInputElement;
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(false); // the stopped stamp does not wake the observer again
  });

  const host = (): { host: HTMLElement; root: ShadowRoot } => {
    const h = document.createElement('div');
    document.body.append(h);
    return { host: h, root: h.attachShadow({ mode: 'open' }) };
  };

  it('stamps a tel field flipped to text inside an open shadow root that existed at the start', async () => {
    const { root } = host();
    root.innerHTML = '<input type="tel" class="bugsee-unmask">';
    const el = root.querySelector('input') as HTMLInputElement;
    const stamp = installSensitiveStamp();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('stamps it in a shadow root attached to a host added AFTER the start', async () => {
    const stamp = installSensitiveStamp();
    const h = document.createElement('div');
    const root = h.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="hidden">';
    document.body.append(h);
    await settle();
    const el = root.querySelector('input') as HTMLInputElement;
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('reaches a shadow root nested inside another', async () => {
    const outer = host().root;
    const inner = document.createElement('div');
    outer.append(inner);
    const innerRoot = inner.attachShadow({ mode: 'open' });
    innerRoot.innerHTML = '<input type="tel">';
    const el = innerRoot.querySelector('input') as HTMLInputElement;
    const stamp = installSensitiveStamp();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('stamps what the latch already holds inside a shadow root at the start', () => {
    const { root } = host();
    root.innerHTML = '<input type="text">';
    const el = root.querySelector('input') as HTMLInputElement;
    latchSensitiveInput(el);
    const stamp = installSensitiveStamp();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('a host moved out and back is reached again without being observed twice', async () => {
    const { host: h, root } = host();
    root.innerHTML = '<input type="tel">';
    const stamp = installSensitiveStamp();
    h.remove();
    document.body.append(h); // an added record naming a root already reached
    await settle();
    const el = root.querySelector('input') as HTMLInputElement;
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('a root named by a later record is not observed again', () => {
    const { host: h, root } = host();
    root.innerHTML = '<input>';
    const observe = vi.fn();
    let pending: unknown[] = [];
    class Spy {
      observe = observe;
      disconnect() {}
      takeRecords() {
        const out = pending;
        pending = [];
        return out;
      }
    }
    const s = installSensitiveStamp({ target: document, observer: Spy as never });
    pending = [{ type: 'childList', target: document.body, addedNodes: [h], removedNodes: [] }];
    s.drain();
    expect(observe.mock.calls.filter((c) => c[0] === root)).toHaveLength(1);
    s.stop();
  });

  it('observes a root once, however often it is reached', () => {
    const { root } = host();
    const observe = vi.fn();
    class Spy {
      observe = observe;
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    root.innerHTML = '<input>';
    const s = installSensitiveStamp({ target: document, observer: Spy as never });
    const calls = observe.mock.calls.length;
    s.drain();
    expect(observe.mock.calls.length).toBe(calls);
    expect(observe.mock.calls.filter((c) => c[0] === root)).toHaveLength(1);
    s.stop();
  });

  it('a shadow root attached to an element ALREADY in the page (a custom element upgraded) is reached at attachShadow', async () => {
    const h = document.createElement('div');
    document.body.append(h); // no record will ever name the root
    const stamp = installSensitiveStamp();
    const root = h.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="tel" class="bugsee-unmask">';
    const el = root.querySelector('input') as HTMLInputElement;
    await settle();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('a CLOSED root is reached too, from the value attachShadow returns', async () => {
    const h = document.createElement('div');
    document.body.append(h);
    const stamp = installSensitiveStamp();
    const closed = h.attachShadow({ mode: 'closed' });
    closed.innerHTML = '<input type="tel">';
    const el = closed.querySelector('input') as HTMLInputElement;
    await settle();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it("the attachShadow wrapper is undone by stop, and never throws the host's own error away", () => {
    const native = Element.prototype.attachShadow;
    const stamp = installSensitiveStamp();
    expect(Element.prototype.attachShadow).not.toBe(native);
    expect(() => document.createElement('input').attachShadow({ mode: 'open' })).toThrow(); // the native refusal propagates
    stamp.stop();
    expect(Element.prototype.attachShadow).toBe(native);
  });

  describe('the attachShadow wrapper: one per window, forwarding to the live stamps (#782)', () => {
    const proto = Element.prototype as unknown as Record<string, unknown>;
    let native: unknown;
    beforeEach(() => {
      native = proto.attachShadow;
    });
    afterEach(() => {
      proto.attachShadow = native; // whatever a test left behind, the true native is back for the next
    });

    it('a wrapper put on top of ours (rrweb) is left in place by stop, and ours then forwards nothing', () => {
      const stamp = installSensitiveStamp();
      const ours = Element.prototype.attachShadow;
      const theirs = function (this: Element, init: ShadowRootInit) {
        return ours.call(this, init);
      };
      Element.prototype.attachShadow = theirs;
      stamp.stop();
      expect(Element.prototype.attachShadow).toBe(theirs); // not ours to remove
      const observe = vi.spyOn(MutationObserver.prototype, 'observe');
      document.createElement('div').attachShadow({ mode: 'open' });
      expect(observe).not.toHaveBeenCalled(); // idle after stop
      observe.mockRestore();
    });

    it('start/stop cycles under an rrweb-style wrapper reuse ONE wrapper instead of stacking one per cycle', () => {
      const first = installSensitiveStamp();
      const ours = Element.prototype.attachShadow;
      let stamp = first;
      for (let cycle = 0; cycle < 5; cycle += 1) {
        const below = Element.prototype.attachShadow;
        const theirs = function (this: Element, init: ShadowRootInit) {
          return below.call(this, init);
        };
        Element.prototype.attachShadow = theirs; // rrweb patches after the stamp installed
        stamp.stop(); // the provider stops the stamp first ...
        Element.prototype.attachShadow = below; // ... then rrweb puts back what it found
        stamp = installSensitiveStamp();
        expect(Element.prototype.attachShadow).toBe(ours); // reused, not stacked
      }
      stamp.stop();
      expect(Element.prototype.attachShadow).toBe(native); // alone on top and no stamp left: the native is back
    });

    it('two stamps alive at once both hear of a new root; the wrapper goes only when the last one stops', async () => {
      const a = installSensitiveStamp();
      const b = installSensitiveStamp();
      const h = document.createElement('div');
      document.body.append(h);
      const root = h.attachShadow({ mode: 'open' });
      root.innerHTML = '<input type="tel">';
      const el = root.querySelector('input') as HTMLInputElement;
      a.stop();
      expect(Element.prototype.attachShadow).not.toBe(native); // b still needs it
      el.type = 'text';
      await settle();
      expect(stamped(el)).toBe(true); // b alone observed it
      b.stop();
      expect(Element.prototype.attachShadow).toBe(native);
    });

    it('a wrapper that cannot be taken off (frozen after install) stays idle and stop does not throw', () => {
      const stamp = installSensitiveStamp();
      Object.defineProperty(Element.prototype, 'attachShadow', {
        value: Element.prototype.attachShadow,
        writable: false,
        configurable: true,
      });
      expect(() => stamp.stop()).not.toThrow();
      Object.defineProperty(Element.prototype, 'attachShadow', {
        value: native,
        writable: true,
        configurable: true,
      });
    });

    it("a root attached in a same-origin frame's OWN window (our top-window wrapper never sees it) is reached", async () => {
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const doc = frame.contentDocument as Document;
      const stamp = installSensitiveStamp();
      const h = doc.createElement('div');
      doc.body.append(h);
      const root = h.attachShadow({ mode: 'open' });
      root.innerHTML = '<input type="tel">';
      const el = root.querySelector('input') as HTMLInputElement;
      await settle();
      el.type = 'text';
      await settle();
      expect(stamped(el)).toBe(true);
      stamp.stop();
    });

    it('a frame that navigated to a window NOT reachable at install is claimed there on load; stop gives every claim back', async () => {
      const stamp = installSensitiveStamp();
      const frame = document.createElement('iframe');
      document.body.append(frame);
      stamp.drain(); // the frame is hooked and its first window claimed
      const other = document.createElement('iframe');
      document.body.append(other); // not drained: nothing has reached its window (the realm the frame navigates to)
      const next = other.contentDocument as Document;
      const nextProto = (next.defaultView as unknown as { Element: { prototype: object } }).Element
        .prototype;
      expect(attachShadowHandleCount(nextProto)).toBe(0);
      Object.defineProperty(frame, 'contentDocument', { value: next, configurable: true });
      frame.dispatchEvent(new Event('load'));
      expect(attachShadowHandleCount(nextProto)).toBe(1); // claimed at load, not before
      const h = next.createElement('div');
      next.body.append(h);
      const root = h.attachShadow({ mode: 'open' });
      root.innerHTML = '<input type="tel">';
      const el = root.querySelector('input') as HTMLInputElement;
      el.type = 'text';
      await settle();
      expect(stamped(el)).toBe(true);
      stamp.stop();
      expect(attachShadowHandleCount(nextProto)).toBe(0); // given back at stop, not left for a later call to prune
    });

    it('stop removes the load listener it added to each frame, and a throwing removal costs only itself', () => {
      const frame = document.createElement('iframe');
      const hostile = document.createElement('iframe');
      document.body.append(frame, hostile);
      const remove = vi.spyOn(frame, 'removeEventListener');
      vi.spyOn(hostile, 'removeEventListener').mockImplementation(() => {
        throw new Error('refused');
      });
      const stamp = installSensitiveStamp();
      expect(() => stamp.stop()).not.toThrow();
      expect(remove.mock.calls.filter((c) => c[0] === 'load')).toHaveLength(1);
    });

    it('a host without WeakRef gives nothing back early: the dead handle is pruned by the next attachShadow, and a late load does nothing', () => {
      vi.stubGlobal('WeakRef', undefined);
      try {
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const doc = frame.contentDocument as Document;
        const proto = (doc.defaultView as unknown as { Element: { prototype: object } }).Element
          .prototype;
        const stamp = installSensitiveStamp();
        expect(attachShadowHandleCount(proto)).toBe(1);
        expect(() => stamp.stop()).not.toThrow();
        expect(attachShadowHandleCount(proto)).toBe(1); // dead, still listed
        const observe = vi.spyOn(MutationObserver.prototype, 'observe');
        frame.dispatchEvent(new Event('load')); // the listener is still there: it does nothing
        doc.createElement('div').attachShadow({ mode: 'open' });
        expect(observe).not.toHaveBeenCalled(); // the dead handle reaches nothing ...
        expect(attachShadowHandleCount(proto)).toBe(0); // ... and is pruned by that call
        observe.mockRestore();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('a frame document whose window cannot be read (cross-origin style throw) is still observed', async () => {
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const doc = frame.contentDocument as Document;
      Object.defineProperty(doc, 'defaultView', {
        get() {
          throw new Error('cross-origin');
        },
      });
      doc.body.innerHTML = '<input type="tel">';
      const el = doc.querySelector('input') as HTMLInputElement;
      const stamp = installSensitiveStamp();
      el.type = 'text';
      await settle();
      expect(stamped(el)).toBe(true);
      stamp.stop();
    });

    it('a root nested in a root reached earlier, attached by a copy of attachShadow the wrapper never saw, is found by the rescan', async () => {
      const outer = host();
      const stamp = installSensitiveStamp();
      stamp.rescan(); // the outer root is reached
      const inner = document.createElement('div');
      outer.root.append(inner);
      stamp.drain();
      const nativeAttach = native as (this: Element, init: ShadowRootInit) => ShadowRoot;
      const innerRoot = nativeAttach.call(inner, { mode: 'open' }); // nothing delivers it
      innerRoot.innerHTML = '<input type="tel">';
      const el = innerRoot.querySelector('input') as HTMLInputElement;
      latchSensitiveInput(el);
      stamp.rescan(); // already-reached outer is walked again, and the inner root with it
      expect(stamped(el)).toBe(true);
      stamp.stop();
    });
  });

  it('a stand-in target never touches the global prototype', () => {
    const native = Element.prototype.attachShadow;
    const stamp = installSensitiveStamp({ target: document });
    expect(Element.prototype.attachShadow).toBe(native);
    stamp.stop();
  });

  it('a frozen Element.prototype (the patch is refused) leaves the stamp working without the wrapper', () => {
    vi.stubGlobal('Element', { prototype: Object.freeze({ attachShadow() {} }) });
    try {
      const stamp = installSensitiveStamp();
      expect(() => stamp.stop()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an Element.prototype whose attachShadow is not a function is left alone', () => {
    const proto: Record<string, unknown> = { attachShadow: 1 };
    vi.stubGlobal('Element', { prototype: proto });
    try {
      const stamp = installSensitiveStamp();
      expect(proto.attachShadow).toBe(1);
      expect(() => stamp.stop()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a host with no Element.prototype.attachShadow is simply not wrapped', () => {
    vi.stubGlobal('Element', undefined);
    try {
      const stamp = installSensitiveStamp();
      expect(() => stamp.stop()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a same-origin frame document is observed too', async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const doc = frame.contentDocument as Document;
    doc.body.innerHTML = '<input type="tel">';
    const el = doc.querySelector('input') as HTMLInputElement;
    const stamp = installSensitiveStamp();
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('a root that cannot be observed, or a host whose shadowRoot throws, costs only itself', () => {
    const h = document.createElement('div');
    document.body.append(h);
    Object.defineProperty(h, 'shadowRoot', {
      get() {
        throw new Error('hostile');
      },
    });
    const { root } = host();
    root.innerHTML = '<input type="text">';
    latchSensitiveInput(root.querySelector('input'));
    const real = MutationObserver.prototype.observe;
    const refuse = vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(function (
      this: MutationObserver,
      target: Node,
      options?: MutationObserverInit,
    ) {
      if (target === root) throw new Error('refused');
      return real.call(this, target, options);
    });
    expect(() => installSensitiveStamp().stop()).not.toThrow();
    refuse.mockRestore();
  });

  it('a subtree whose querySelectorAll throws offers no roots and no inputs', () => {
    const stamp = installSensitiveStamp();
    const bad = document.createElement('div');
    Object.defineProperty(bad, 'querySelectorAll', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(() => document.body.append(bad)).not.toThrow();
    stamp.drain();
    stamp.stop();
  });

  it('a host past 1,500 siblings is reached', async () => {
    const stamp = installSensitiveStamp();
    const wrap = document.createElement('div');
    for (let i = 0; i < 1500; i += 1) wrap.append(document.createElement('span'));
    const late = document.createElement('div');
    wrap.append(late);
    const root = late.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="tel">';
    document.body.append(wrap);
    await settle();
    const el = root.querySelector('input') as HTMLInputElement;
    el.type = 'text';
    await settle();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('EVERY element is looked at: a host past 2,500 siblings is reached at the start and when added (no bound)', async () => {
    const wrap = document.createElement('div');
    for (let i = 0; i < 2500; i += 1) wrap.append(document.createElement('span'));
    const late = document.createElement('div');
    wrap.append(late);
    const root = late.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="tel">';
    const el = root.querySelector('input') as HTMLInputElement;
    latchSensitiveInput(el);
    document.body.append(wrap); // present at the start
    const stamp = installSensitiveStamp();
    expect(stamped(el)).toBe(true);
    stamp.stop();
    document.body.removeChild(wrap);
    el.removeAttribute(PASSWORD_STAMP_ATTRIBUTE);
    const again = installSensitiveStamp();
    document.body.append(wrap); // added after the start
    again.drain();
    expect(stamped(el)).toBe(true);
    again.stop();
  });
});

describe('a field revealed while detached (#782 gap 3)', () => {
  it('an input the latch holds is stamped when it is added back, flipped while it was never in the document', () => {
    const stamp = installSensitiveStamp();
    const el = document.createElement('input');
    el.type = 'password';
    el.className = 'bugsee-unmask';
    latchSensitiveInput(el); // something read it as sensitive while it was a password
    el.type = 'text'; // detached: no observer here ever gets a record for this
    expect(stamped(el)).toBe(false);
    document.body.append(el); // an added record naming the input itself
    stamp.drain();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('also when the latched input arrives inside a wrapper', () => {
    const stamp = installSensitiveStamp();
    const el = document.createElement('input');
    latchSensitiveInput(el);
    const wrap = document.createElement('div');
    wrap.append(el);
    document.body.append(wrap);
    stamp.drain();
    expect(stamped(el)).toBe(true);
    stamp.stop();
  });

  it('a wrapper arriving with an input nothing latched stamps nothing', () => {
    const stamp = installSensitiveStamp();
    const wrap = document.createElement('div');
    wrap.innerHTML = '<input type="text">';
    document.body.append(wrap);
    stamp.drain();
    expect(stamped(wrap.querySelector('input') as Element)).toBe(false);
    stamp.stop();
  });
});
