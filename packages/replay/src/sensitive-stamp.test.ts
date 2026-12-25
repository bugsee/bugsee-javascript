// @vitest-environment jsdom

import {
  forgetRecentReplacements,
  latchSensitiveReplacements,
  PASSWORD_STAMP_ATTRIBUTE,
  SENSITIVE_INPUT_SELECTOR,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installSensitiveStamp } from './sensitive-stamp';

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
