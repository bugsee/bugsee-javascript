// @vitest-environment jsdom
import { forgetRecentReplacements, useReplacementClock } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectSecureAreas,
  createObscuringSource,
  SECURE_INPUT_SELECTOR,
} from './obscuring-source';
import { getShadowTracker } from './shadow-roots';

// Each test's `innerHTML` reset removes password fields: that must not bleed into the next test's swap.
beforeEach(() => forgetRecentReplacements());
afterEach(() => vi.unstubAllGlobals());

// The native-side masking floor, asserted against REAL elements.
//
// Every other test in this package drives a FAKE document keyed by the literal selector string, so none of
// them can see what the selector actually matches. That is why this floor silently drifted behind
// @bugsee/replay's: it carried only `type=password` and `autocomplete*="cc-"`, with no ` i` flag, while the
// replay floor gained `one-time-code`, `type=tel`, `autocomplete*="password"` and the `data-rr-is-password`
// stamp. These rects are what native paints over in its captured VIDEO frames — a field missing here is
// legible in the recording, whatever the DOM-replay side does.

const matches = (html: string): boolean => {
  document.body.innerHTML = html;
  const el = document.querySelector('input');
  // `?? false` keeps this FAIL-CLOSED: a fixture whose input never parsed reports "not secure" and fails
  // its case loudly, rather than being read as a pass.
  return el?.matches(SECURE_INPUT_SELECTOR) ?? false;
};

describe('the WebView secure-input floor', () => {
  it.each([
    ['type=password', '<input type="password">'],
    ['type=PASSWORD (case)', '<input type="PASSWORD">'],
    ['type=tel', '<input type="tel">'],
    ['type=TEL (case)', '<input type="TEL">'],
    ['autocomplete=cc-number', '<input autocomplete="cc-number">'],
    ['autocomplete=CC-NUMBER (case)', '<input autocomplete="CC-NUMBER">'],
    ['multi-token cc', '<input autocomplete="section-b shipping cc-number">'],
    ['autocomplete=current-password', '<input autocomplete="current-password">'],
    ['autocomplete=new-password', '<input autocomplete="new-password">'],
    ['autocomplete=one-time-code', '<input autocomplete="one-time-code">'],
    ['multi-token one-time-code', '<input autocomplete="webauthn one-time-code">'],
    ['rrweb password stamp', '<input type="text" data-rr-is-password="true">'],
  ])('masks %s', (_label, html) => {
    expect(matches(html)).toBe(true);
  });

  it.each([
    ['a plain text input', '<input type="text">'],
    ['a search box', '<input type="search" autocomplete="off">'],
    ['an email field', '<input type="email" autocomplete="email">'],
    ['a name field', '<input autocomplete="given-name">'],
  ])('does NOT mask %s — the floor stays surgical', (_label, html) => {
    expect(matches(html)).toBe(false);
  });

  it.each([
    ['password', '<input type="password" class="bugsee-show">'],
    ['cc-number', '<input autocomplete="cc-number" class="bugsee-show">'],
    ['one-time-code', '<input autocomplete="webauthn one-time-code" class="bugsee-show">'],
    ['tel', '<input type="tel" class="bugsee-show">'],
  ])('honours the legacy `.bugsee-show` opt-out on %s', (_label, html) => {
    // Every matcher must carry the opt-out, not just the first — the legacy contract is per-element.
    expect(matches(html)).toBe(false);
  });

  // The floor is FORM-CONTROL scoped: it hit-tests `input` elements. Nothing pinned that, so shaping the
  // shared `@bugsee/core` matcher list without the `input` prefix (which widens the floor to any node
  // carrying a `type`/`autocomplete`/`data-rr-is-password` attribute) went unnoticed. Over-masking is
  // fail-safe but it is not the contract, and a rect over an unrelated `<div type="tel">` blanks real UI.
  it('scopes every matcher to an input element', () => {
    for (const fragment of SECURE_INPUT_SELECTOR.split(',')) {
      expect(fragment.trim().startsWith('input[')).toBe(true);
    }
    document.body.innerHTML = '<div type="tel"></div><span data-rr-is-password="true"></span>';
    for (const el of document.body.children) expect(el.matches(SECURE_INPUT_SELECTOR)).toBe(false);
  });

  it('is a selector the DOM can actually parse', () => {
    expect(() => document.createElement('div').matches(SECURE_INPUT_SELECTOR)).not.toThrow();
  });
});

// #766 — a show-password toggle flips `type` away from `password`; the live selector then stops matching and
// native would unmask the field (and stop hiding the keyboard) while the plaintext is on screen. A field that
// has matched once is LATCHED: it stays secure until `.bugsee-show` is set on it.
describe('the secure-input latch (show-password toggle)', () => {
  const field = (html: string): HTMLInputElement => {
    document.body.innerHTML = html;
    return document.querySelector('input') as HTMLInputElement;
  };
  const areas = (): ReturnType<typeof collectSecureAreas> => collectSecureAreas(document);

  it('keeps the area and the focus flag after type=password flips to text', () => {
    const el = field('<input type="password">');
    el.focus();
    expect(areas()).toHaveLength(1);
    el.type = 'text';
    expect(el.matches(SECURE_INPUT_SELECTOR)).toBe(false);
    const after = areas();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ type: 'text', focused: true });
  });

  it('a field that was NEVER secure is not reported', () => {
    field('<input type="text">');
    areas();
    expect(areas()).toEqual([]);
  });

  it('`.bugsee-show` still opts a latched field out, and removing it re-secures', () => {
    const el = field('<input type="password">');
    areas();
    el.type = 'text';
    el.classList.add('bugsee-show');
    expect(areas()).toEqual([]);
    el.classList.remove('bugsee-show');
    expect(areas()).toHaveLength(1);
  });

  it('survives text -> password -> text', () => {
    const el = field('<input type="text">');
    el.type = 'password';
    expect(areas()).toHaveLength(1);
    el.type = 'text';
    expect(areas()).toHaveLength(1);
    el.type = 'password';
    el.type = 'text';
    expect(areas()).toHaveLength(1);
  });

  it('survives detach and re-insert', () => {
    const el = field('<input type="password">');
    areas();
    el.type = 'text';
    el.remove();
    expect(areas()).toEqual([]);
    document.body.appendChild(el);
    expect(areas()).toHaveLength(1);
  });

  it('reports a latched field once even when it matches again', () => {
    const el = field('<input type="password">');
    areas();
    el.type = 'text';
    el.type = 'password';
    expect(areas()).toHaveLength(1);
  });

  it('latches a flip that happens BEFORE any collection, from the mutation record old value', async () => {
    const el = field('<input type="password">');
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
    });
    src.start();
    el.type = 'text'; // flipped with no collection in between
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('latches from an old value that is any sensitive type (tel), not an arbitrary one', async () => {
    const el = field('<input type="search">');
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    el.type = 'text';
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toEqual([]);
    el.type = 'tel';
    el.type = 'text';
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('an unrelated attribute change whose old value looks like a sensitive type does not latch', async () => {
    const el = field('<input type="text" class="password">');
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    el.className = 'other';
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toEqual([]);
    src.stop();
  });

  it('a toggle that REPLACES the input hands the latch to the new element (#773)', async () => {
    document.body.innerHTML = '<div id="row"><input id="pw" type="password"></div>';
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    swapped.type = 'text';
    swapped.id = 'pw';
    (row.firstElementChild as Element).remove(); // never read while it was a password
    row.appendChild(swapped);
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('an animated swap (new field first, old one removed a task later) and a swapped whole form stay masked (#773)', async () => {
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    const row = document.getElementById('row') as HTMLElement;
    const old = row.firstElementChild as Element;
    const form = document.createElement('div');
    form.innerHTML = '<input type="text" name="a"><input type="text" name="b">';
    row.appendChild(form);
    await new Promise((r) => setTimeout(r, 0));
    old.remove();
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toHaveLength(2);
    src.stop();
  });

  it('a field masked only by the swap lease is released and RE-POSTED once the lease lapses (#884)', async () => {
    // exact timers: the last sample must land AFTER the lease (the margin), not on its boundary, or the field reads as still leased
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    useReplacementClock(() => Date.now()); // the latch's own clock is bound at load: drive it with the same fake time
    try {
      // a ResizeObserver that never fires: with none, the source falls back to a slow poll, which would re-post on its own
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(): void {}
          disconnect(): void {}
        },
      );
      document.body.innerHTML = '<div id="row"><input type="password"></div>';
      const posted: number[] = [];
      const src = createObscuringSource({
        document: document as never,
        onChange: (areas) => posted.push(areas.length),
      });
      src.start();
      const row = document.getElementById('row') as HTMLElement;
      const old = row.firstElementChild as Element;
      const form = document.createElement('div');
      form.innerHTML = '<input type="text" name="a"><input type="text" name="b">';
      row.appendChild(form);
      await vi.advanceTimersByTimeAsync(0);
      old.remove();
      await vi.advanceTimersByTimeAsync(0);
      expect(posted.at(-1)).toBe(2); // masked inside the lease (fail closed)
      await vi.advanceTimersByTimeAsync(1900);
      expect(posted.at(-1)).toBe(2); // and still masked just before it lapses
      await vi.advanceTimersByTimeAsync(600); // no DOM change: only the lapse itself can make the page post again
      expect(posted.at(-1)).toBe(0);
      expect(src.snapshot()).toEqual([]);
      src.stop();
    } finally {
      useReplacementClock(undefined);
      vi.useRealTimers();
    }
  });

  it('the end of a CSS motion inside the lease does not cancel the re-post when it lapses (#884)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    useReplacementClock(() => Date.now());
    try {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(): void {}
          disconnect(): void {}
        },
      );
      document.body.innerHTML = '<div id="row"><input type="password"></div>';
      const posted: number[] = [];
      const src = createObscuringSource({
        document: document as never,
        onChange: (areas) => posted.push(areas.length),
      });
      src.start();
      const row = document.getElementById('row') as HTMLElement;
      const old = row.firstElementChild as Element;
      const form = document.createElement('div');
      form.innerHTML = '<input type="text" name="a"><input type="text" name="b">';
      row.appendChild(form);
      await vi.advanceTimersByTimeAsync(0);
      old.remove();
      await vi.advanceTimersByTimeAsync(0);
      expect(posted.at(-1)).toBe(2);
      await vi.advanceTimersByTimeAsync(500);
      document.dispatchEvent(new Event('animationstart'));
      document.dispatchEvent(new Event('animationend')); // the last motion ended: it asks the sampler to stop
      await vi.advanceTimersByTimeAsync(2100);
      expect(posted.at(-1)).toBe(0);
      src.stop();
    } finally {
      useReplacementClock(undefined);
      vi.useRealTimers();
    }
  });

  it('stop() forgets the lease deadline: a restarted source does not keep sampling for a lease it never swapped (#884)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    useReplacementClock(() => Date.now());
    try {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(): void {}
          disconnect(): void {}
        },
      );
      document.body.innerHTML = '<div id="row"><input type="password"></div>';
      const src = createObscuringSource({ document: document as never, onChange: () => undefined });
      src.start();
      const row = document.getElementById('row') as HTMLElement;
      const old = row.firstElementChild as Element;
      row.appendChild(document.createElement('input'));
      old.remove();
      await vi.advanceTimersByTimeAsync(0); // a swap: the lease pulse is armed
      src.stop();
      src.start();
      document.dispatchEvent(new Event('animationstart'));
      document.dispatchEvent(new Event('animationend')); // one settled sample, then it must stop
      await vi.advanceTimersByTimeAsync(1300); // (the latch's own sweep is due by now; only a stale lease deadline could keep a sample armed)
      const pending = vi.getTimerCount();
      src.stop();
      expect(pending).toBe(0);
    } finally {
      useReplacementClock(undefined);
      vi.useRealTimers();
    }
  });

  it('a password field flipped to text AND removed in the same batch, never collected, still latches its replacement (#773)', async () => {
    document.body.innerHTML = '<div id="row"><input type="password"></div>';
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    const row = document.getElementById('row') as HTMLElement;
    const old = row.firstElementChild as HTMLInputElement;
    old.type = 'text'; // flipped ...
    old.remove(); // ... removed ...
    row.appendChild(document.createElement('input')); // ... replaced, all before one observer delivery
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('a replacement of a field that was never secret stays unmasked (#773)', async () => {
    document.body.innerHTML = '<div id="row"><input type="text"></div>';
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    const row = document.getElementById('row') as HTMLElement;
    (row.firstElementChild as Element).remove();
    row.appendChild(document.createElement('input'));
    await new Promise((r) => setTimeout(r, 0));
    expect(src.snapshot()).toEqual([]);
    src.stop();
  });

  it('a field inside a shadow root is latched too', () => {
    getShadowTracker();
    document.body.innerHTML = '';
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="password">';
    areas();
    (root.querySelector('input') as HTMLInputElement).type = 'text';
    expect(areas()).toHaveLength(1);
  });
});
