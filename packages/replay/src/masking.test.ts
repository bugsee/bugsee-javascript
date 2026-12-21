// @vitest-environment jsdom -- the selector guards are asserted against the real DOM matcher
import { describe, expect, it, vi } from 'vitest';
import { CANVAS_SELECTOR, MEDIA_SELECTOR, resolveReplayMaskingOptions } from './masking';

describe('resolveReplayMaskingOptions — fail-closed defaults', () => {
  it('defaults to masking ALL text, ALL inputs, and blocking ALL media', () => {
    const m = resolveReplayMaskingOptions();
    expect(m.maskAllInputs).toBe(true);
    expect(m.maskAllText).toBe(true); // every text node masked, with per-element opt-out
    expect(m.blockSelector).toContain(MEDIA_SELECTOR); // blockAllMedia
  });

  it('wires the .bugsee-unmask / .bugsee-show opt-out selectors', () => {
    const m = resolveReplayMaskingOptions();
    expect(m.unmaskTextSelector).toContain('.bugsee-unmask');
    expect(m.unmaskInputSelector).toContain('.bugsee-unmask');
    expect(m.unblockSelector).toContain('.bugsee-show');
  });

  it('appends caller-provided unmask/unblock selectors', () => {
    const m = resolveReplayMaskingOptions({
      unmaskTextSelector: '.keep-visible',
      unblockSelector: '.show-chart',
    });
    expect(m.unmaskTextSelector).toContain('.keep-visible');
    expect(m.unblockSelector).toContain('.show-chart');
  });

  it('declares the sensitive types the live input observer gates on, with maskAllInputs off', () => {
    // NOTE: this asserts a property of the returned CONFIG. It is not the hard-floor guarantee — rrweb never
    // consults `maskInputOptions` for an element matched by the un-mask selector, which is exactly how the
    // documented floor came to be false while this test passed. The floor
    // itself is asserted against real rrweb in masking.integration.test.ts; this only pins that `tel` is
    // declared, since the live observer gates on this map alone.
    const m = resolveReplayMaskingOptions({ maskAllInputs: false });
    expect(m.maskAllInputs).toBe(false);
    expect(m.maskInputOptions).toEqual({ password: true, tel: true, hidden: true, file: true });
  });

  it('falls back to the fail-closed defaults when handed a non-object', () => {
    // `replay: null` / a stray string from untyped JS must not produce a half-built config.
    for (const bad of [null, 'yes', 42]) {
      const m = resolveReplayMaskingOptions(bad as never);
      expect(m.maskAllText, String(bad)).toBe(true);
      expect(m.maskAllInputs, String(bad)).toBe(true);
      expect(m.blockSelector, String(bad)).toContain(MEDIA_SELECTOR);
    }
  });

  it('masks an unknown attribute and passes a structural one through', () => {
    const mask = resolveReplayMaskingOptions().maskAttributeFn as (k: string, v: string) => string;
    expect(mask('data-user-email', 'a@b.com')).toBe('*******'); // length preserved, value gone
    expect(mask('CLASS', 'card')).toBe('card'); // matched case-insensitively
  });

  it('returns a non-string attribute value untouched instead of throwing', () => {
    // rrweb hands a boolean/number for some properties; `'*'.repeat(value.length)` would throw on those,
    // and a throw here escapes into the host page's serialization. Not
    // reachable through rrweb itself, so it is pinned directly.
    const mask = resolveReplayMaskingOptions().maskAttributeFn as (
      k: string,
      v: unknown,
    ) => unknown;
    expect(() => mask('data-x', true)).not.toThrow();
    expect(mask('data-x', true)).toBe(true);
    expect(mask('data-x', 42)).toBe(42);
  });

  it('never lets a sensitive input match the input un-mask selector', () => {
    const m = resolveReplayMaskingOptions({ unmaskTextSelector: '*' });
    // Every fragment is one of Bugsee's own marks — the caller's `*` reaches TEXT only, never input values.
    for (const fragment of m.unmaskInputSelector.split(',')) {
      expect(
        fragment.startsWith('.bugsee-unmask') || fragment.startsWith('[data-bugsee-unmask]'),
        fragment,
      ).toBe(true);
      // …and each carries the full sensitive guard, so no fragment can admit a sensitive input.
      for (const guard of ['password', 'tel', 'cc-', 'one-time-code']) {
        expect(fragment, guard).toContain(`:not([`);
        expect(fragment, guard).toContain(guard);
      }
    }
    expect(m.unmaskTextSelector).toContain('*'); // the caller's text opt-out is untouched
  });

  it('keeps a file input out of the input un-mask selector, so the `file` floor holds under a mark', () => {
    const m = resolveReplayMaskingOptions({ maskAllInputs: false });
    for (const mark of ['class', 'data']) {
      for (const type of ['file', 'FILE']) {
        const el = document.createElement('input');
        if (mark === 'class') el.className = 'bugsee-unmask';
        else el.setAttribute('data-bugsee-unmask', '');
        el.setAttribute('type', type);
        expect(el.matches(m.unmaskInputSelector), `${mark} ${type}`).toBe(false);
        // the file name then reaches rrweb's input rules, where the floor masks it
        expect(m.maskInputOptions.file).toBe(true);
      }
    }
    const text = document.createElement('input');
    text.className = 'bugsee-unmask';
    text.setAttribute('type', 'text');
    expect(text.matches(m.unmaskInputSelector)).toBe(true); // the mark still works on an ordinary field
  });

  it('excludes an element rrweb has stamped as a former password field', () => {
    // rrweb sets `data-rr-is-password` when a field's type is flipped away from `password` — its own memory
    // of what the field is. Without it in the guard, a `.bugsee-unmask` show-password toggle un-masked a
    // field rrweb was still protecting, i.e. the Bugsee mark made things WORSE than no SDK at all.
    const m = resolveReplayMaskingOptions();
    const el = document.createElement('input');
    el.className = 'bugsee-unmask';
    el.setAttribute('type', 'text');
    el.setAttribute('data-rr-is-password', 'true');
    expect(el.matches(m.unmaskInputSelector)).toBe(false);
    expect(el.matches(m.ignoreSelector)).toBe(true); // and its input events are not recorded
  });

  it('masks a marked element’s attribute even when `matches` itself throws (fail closed)', () => {
    const mask = resolveReplayMaskingOptions({ maskAllText: false }).maskAttributeFn as (
      k: string,
      v: string,
      el: unknown,
    ) => string;
    const hostile = {
      closest: () => {
        throw new Error('hostile element');
      },
    };
    expect(mask('data-ssn', '123-45-6789', hostile)).toBe('***********');
  });

  it('rejects a selector that `matches` cannot parse, even if `querySelector` can', () => {
    // Validation must use the API rrweb consumes. Measured divergence in jsdom: `div:has(:has(div))` passes
    // querySelector and THROWS in matches() — and rrweb's `matches()` call sites are exactly the fail-open
    // this validation exists to close.
    const errors: unknown[] = [];
    const m = resolveReplayMaskingOptions(
      { blockSelector: 'div:has(:has(div))' },
      { onError: (e) => errors.push(e) },
    );
    expect(errors).toHaveLength(1);
    expect(() => document.createElement('div').matches(m.blockSelector)).not.toThrow();
  });

  it('when maskAllText is false, masks only Bugsee-marked text (not everything)', () => {
    const m = resolveReplayMaskingOptions({ maskAllText: false });
    expect(m.maskAllText).toBe(false);
    expect(m.maskTextSelector).toContain('.bugsee-mask');
    expect(m.maskTextSelector).toContain('[data-bugsee-mask]');
  });

  it('when blockAllMedia is false, media is NOT force-blocked (only Bugsee-marked)', () => {
    const m = resolveReplayMaskingOptions({ blockAllMedia: false });
    expect(m.blockSelector).not.toContain(MEDIA_SELECTOR);
    expect(m.blockSelector).toContain('.bugsee-block');
    expect(m.blockSelector).toContain('[data-bugsee-block]');
  });

  it('blocks ALL canvas when blockAllCanvas is set (strict opt-in-per-canvas via .bugsee-show)', () => {
    const m = resolveReplayMaskingOptions({ blockAllCanvas: true });
    expect(m.blockSelector).toContain(CANVAS_SELECTOR); // 'canvas' added to the block set
    expect(m.unblockSelector).toContain('.bugsee-show'); // opted-in canvases un-block via the existing selector
  });

  // rrweb's canvas observers test `blockSelector` ALONE (`isBlocked(el, blockClass, blockSelector, true)` is
  // never handed the `unblockSelector`), so a bare `canvas` in the block set kills recording of an opted-in
  // canvas too (issue #352). The opt-in therefore has to be part of the block selector itself.
  describe('blockAllCanvas: the .bugsee-show opt-in lives INSIDE the block selector (#352)', () => {
    const blocks = (selector: string, html: string): boolean => {
      document.body.innerHTML = html;
      const el = document.getElementById('c') as HTMLElement;
      return el.matches(selector);
    };

    it.each([
      ['a plain canvas', '<canvas id="c"></canvas>', true],
      ['a .bugsee-show canvas', '<canvas id="c" class="bugsee-show"></canvas>', false],
      ['a [data-bugsee-show] canvas', '<canvas id="c" data-bugsee-show></canvas>', false],
      ['a canvas with an unrelated class', '<canvas id="c" class="other"></canvas>', true],
      ['a .bugsee-block canvas', '<canvas id="c" class="bugsee-show bugsee-block"></canvas>', true],
      ['a non-canvas element', '<div id="c"></div>', false],
    ])('blockSelector, as rrweb tests it, matches %s: %s', (_name, html, expected) => {
      const m = resolveReplayMaskingOptions({ blockAllCanvas: true });
      expect(blocks(m.blockSelector, html)).toBe(expected);
    });

    it('honours a caller unblockSelector for canvas as well', () => {
      const m = resolveReplayMaskingOptions({
        blockAllCanvas: true,
        unblockSelector: '#opted, .rec',
      });
      expect(blocks(m.blockSelector, '<canvas id="c" class="rec"></canvas>')).toBe(false);
      document.body.innerHTML = '<canvas id="opted"></canvas>';
      expect(document.getElementById('opted')?.matches(m.blockSelector)).toBe(false);
      expect(blocks(m.blockSelector, '<canvas id="c" class="nope"></canvas>')).toBe(true);
    });

    it('an invalid caller unblockSelector is dropped and the canvas stays blocked unless opted in', () => {
      const m = resolveReplayMaskingOptions({ blockAllCanvas: true, unblockSelector: 'div[' });
      expect(blocks(m.blockSelector, '<canvas id="c"></canvas>')).toBe(true);
      expect(blocks(m.blockSelector, '<canvas id="c" class="bugsee-show"></canvas>')).toBe(false);
    });

    /** Make `matches()` reject a selector the way a real browser rejects `:not(div::before)`. */
    const rejectInsideNot = (token: string) => {
      const original = Element.prototype.matches;
      return vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
        this: Element,
        selector: string,
      ) {
        if (selector.includes(':not(') && selector.includes(token)) {
          throw new SyntaxError('invalid in :not()');
        }
        return original.call(this, selector);
      } as never);
    };

    it('a caller unblockSelector invalid inside :not() keeps the built-in opt-in and is reported', () => {
      const spy = rejectInsideNot('::before');
      const errors: unknown[] = [];
      try {
        const m = resolveReplayMaskingOptions(
          { blockAllCanvas: true, unblockSelector: 'div::before' },
          { onError: (e) => errors.push(e) },
        );
        spy.mockRestore();
        expect(blocks(m.blockSelector, '<canvas id="c" data-bugsee-show></canvas>')).toBe(false);
        expect(blocks(m.blockSelector, '<canvas id="c" class="bugsee-show"></canvas>')).toBe(false);
        expect(blocks(m.blockSelector, '<canvas id="c"></canvas>')).toBe(true);
        expect(errors).toHaveLength(1);
        expect(String((errors[0] as Error).message)).toContain('div::before');
      } finally {
        spy.mockRestore();
      }
    });

    it('the same caller selector with no onError sink does not throw', () => {
      const spy = rejectInsideNot('::before');
      try {
        const m = resolveReplayMaskingOptions({
          blockAllCanvas: true,
          unblockSelector: 'a::after',
        });
        expect(m.blockSelector).toContain(':not(.bugsee-show)');
      } finally {
        spy.mockRestore();
      }
    });

    it('falls back to a bare canvas when not even the built-in opt-in parses, caller selector or not', () => {
      const spy = rejectInsideNot('.bugsee-show');
      try {
        const m = resolveReplayMaskingOptions({ blockAllCanvas: true, unblockSelector: '.rec' });
        expect(m.blockSelector.split(',')).toContain(CANVAS_SELECTOR);
      } finally {
        spy.mockRestore();
      }
    });

    it('spells the built-in opt-in as chained :not()s (no selector list)', () => {
      const m = resolveReplayMaskingOptions({ blockAllCanvas: true });
      expect(m.blockSelector).toContain('canvas:not(.bugsee-show):not([data-bugsee-show])');
      expect(m.blockSelector).not.toContain(':not(.bugsee-show,');
    });

    it('a caller unblockSelector is its own chained :not(), reported nowhere when valid', () => {
      const errors: unknown[] = [];
      const m = resolveReplayMaskingOptions(
        { blockAllCanvas: true, unblockSelector: '.rec' },
        { onError: (e) => errors.push(e) },
      );
      expect(m.blockSelector).toContain(':not([data-bugsee-show]):not(.rec)');
      expect(errors).toEqual([]);
    });

    // Browsers auto-close an unclosed `(`, `[` or string at the END of a selector. Such a caller selector
    // parses alone, so it used to pass validation, and then the NEXT joined fragment (the caller's own
    // blockSelector) was swallowed by the open bracket and silently stopped blocking.
    describe('a caller selector with an unclosed bracket cannot swallow the fragments joined after it', () => {
      /** Emulate a browser's auto-close: with an unclosed `(` before the trailing probe alternative, the open
       *  group runs on over the comma, so the probe can no longer match by itself. */
      const emulateAutoClose = () => {
        const original = Element.prototype.matches;
        return vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
          this: Element,
          selector: string,
        ) {
          const at = selector.lastIndexOf(',.__bugsee_selector_probe');
          const head = at < 0 ? '' : selector.slice(0, at);
          const open = (head.match(/\(/g) ?? []).length - (head.match(/\)/g) ?? []).length;
          return open > 0 ? false : original.call(this, selector);
        } as never);
      };

      it('unblockSelector: dropped from the canvas fragment and reported; the later block fragment is intact', () => {
        const spy = emulateAutoClose();
        const errors: unknown[] = [];
        try {
          const m = resolveReplayMaskingOptions(
            { blockAllCanvas: true, blockSelector: '.secret', unblockSelector: '.x:not(.y' },
            { onError: (e) => errors.push(e) },
          );
          expect(m.blockSelector.split(',')).toContain('.secret');
          expect(m.blockSelector).toContain('canvas:not(.bugsee-show):not([data-bugsee-show])');
          expect(m.blockSelector).not.toContain('.x:not(.y');
          expect(errors.some((e) => String((e as Error).message).includes('unblockSelector'))).toBe(
            true,
          );
        } finally {
          spy.mockRestore();
        }
      });

      // A selector that is malformed ONLY at its end still worked before (the browser auto-closes it), and
      // its elements were blocked/masked. Dropping it would FAIL OPEN, so readSelector stays parse-only.
      it.each([
        'blockSelector',
        'maskTextSelector',
        'unmaskTextSelector',
        'ignoreSelector',
        'unblockSelector',
      ])('%s: an end-auto-closed caller selector is kept verbatim, not dropped', (key) => {
        const errors: unknown[] = [];
        const m = resolveReplayMaskingOptions({ [key]: '.card, [data-pii' } as never, {
          onError: (e) => errors.push(e),
        });
        const out = m[key as 'blockSelector'];
        expect(out.endsWith('.card, [data-pii')).toBe(true);
        expect(errors).toEqual([]);
      });

      // The whole defence rests on this: a caller fragment can only swallow what FOLLOWS it. Every joined
      // selector therefore ends with the caller's fragment, and the one thing that is appended after a
      // caller fragment (the canvas `:not()`) is probed on its own. A reorder must fail loudly here.
      it.each([
        'blockSelector',
        'maskTextSelector',
        'unmaskTextSelector',
        'ignoreSelector',
        'unblockSelector',
      ])('invariant: the caller %s fragment is the LAST part of its joined selector', (key) => {
        const m = resolveReplayMaskingOptions({
          blockAllCanvas: true,
          blockAllMedia: true,
          [key]: '.CALLER_LAST',
        } as never);
        expect(m[key as 'blockSelector'].endsWith('.CALLER_LAST')).toBe(true);
      });

      it('a self-contained caller selector is still accepted', () => {
        const spy = emulateAutoClose();
        try {
          const m = resolveReplayMaskingOptions({ blockSelector: '.a:not(.b)' });
          expect(m.blockSelector).toContain('.a:not(.b)');
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('does not weaken a caller blockSelector that names canvas', () => {
      const m = resolveReplayMaskingOptions({ blockAllCanvas: true, blockSelector: 'canvas#c' });
      expect(blocks(m.blockSelector, '<canvas id="c" class="bugsee-show"></canvas>')).toBe(true);
    });

    it('fails closed to a bare `canvas` when the composed selector cannot be parsed', () => {
      const original = Element.prototype.matches;
      const spy = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
        this: Element,
        selector: string,
      ) {
        if (selector.includes(':not(')) throw new SyntaxError('unsupported');
        return original.call(this, selector);
      } as never);
      try {
        const m = resolveReplayMaskingOptions({ blockAllCanvas: true });
        expect(m.blockSelector.split(',')).toContain(CANVAS_SELECTOR);
      } finally {
        spy.mockRestore();
      }
    });

    it('is the same for an invalid blockAllCanvas value (fail closed, still honours the opt-in)', () => {
      const m = resolveReplayMaskingOptions({ blockAllCanvas: 'yes' } as never);
      expect(blocks(m.blockSelector, '<canvas id="c"></canvas>')).toBe(true);
      expect(blocks(m.blockSelector, '<canvas id="c" data-bugsee-show></canvas>')).toBe(false);
    });
  });

  it('does NOT block canvas by default (blockAllCanvas off → the opted-in add-on records canvases)', () => {
    expect(resolveReplayMaskingOptions().blockSelector).not.toContain('canvas');
    expect(resolveReplayMaskingOptions({ blockAllCanvas: false }).blockSelector).not.toContain(
      'canvas',
    );
  });

  // blocking PROTECTS, so an invalid value fails ON (block) and is reported; only boolean false/absent is off.
  it.each([
    'true',
    1,
    null,
    0,
    '',
    {},
  ])('blockAllCanvas=%j (invalid) blocks ALL canvas and reports', (bad) => {
    const errors: unknown[] = [];
    const m = resolveReplayMaskingOptions({ blockAllCanvas: bad } as never, {
      onError: (e) => errors.push(e),
    });
    expect(m.blockSelector).toContain(CANVAS_SELECTOR);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain('blockAllCanvas');
  });

  it('blockAllCanvas invalid still blocks when no onError sink is given', () => {
    expect(resolveReplayMaskingOptions({ blockAllCanvas: 'yes' } as never).blockSelector).toContain(
      CANVAS_SELECTOR,
    );
  });

  it('does NOT block inline <svg> by default, but still blocks SVG <image> (embedded rasters)', () => {
    const tags = MEDIA_SELECTOR.split(',');
    expect(tags).not.toContain('svg');
    expect(tags).toContain('image');
    expect(tags).toContain('feImage'); // SVG filter primitive that carries a raster/data-URI href
    expect(resolveReplayMaskingOptions().blockSelector?.split(',')).not.toContain('svg');
  });

  it('excludes iframes (blocked) — part of the media set', () => {
    expect(MEDIA_SELECTOR).toContain('iframe');
    expect(resolveReplayMaskingOptions().blockSelector).toContain('iframe');
  });

  it('always includes the Bugsee-namespaced block + ignore selectors', () => {
    const m = resolveReplayMaskingOptions();
    expect(m.blockSelector).toContain('.bugsee-block');
    expect(m.blockSelector).toContain('[data-bugsee-block]');
    // Sensitive inputs ride here too — not recording their input events is what closes the live-path leak
    // that `maskInputOptions` (keyed by input TYPE) structurally cannot reach.
    expect(m.ignoreSelector).toContain('.bugsee-ignore');
    expect(m.ignoreSelector).toContain('[data-bugsee-ignore]');
    for (const sensitive of ['password', 'tel', 'cc-', 'one-time-code']) {
      expect(m.ignoreSelector, sensitive).toContain(sensitive);
    }
  });

  it('appends the caller-provided additive selectors', () => {
    const m = resolveReplayMaskingOptions({
      maskAllText: false,
      blockSelector: '.secret',
      ignoreSelector: '.no-track',
      maskTextSelector: '.pii',
    });
    expect(m.maskTextSelector).toContain('.pii');
    expect(m.blockSelector).toContain('.secret');
    expect(m.ignoreSelector).toContain('.no-track');
  });

  it('ignores empty-string additive selectors (no dangling commas)', () => {
    const m = resolveReplayMaskingOptions({
      maskAllText: false,
      blockSelector: '',
      maskTextSelector: '',
    });
    expect(m.blockSelector.startsWith(',')).toBe(false);
    expect(m.blockSelector.endsWith(',')).toBe(false);
    expect(m.blockSelector).not.toContain(',,');
    expect(m.maskTextSelector).not.toContain(',,');
  });
});

describe('resolveReplayMaskingOptions — attribute masking (maskAttributeFn)', () => {
  const el = () =>
    (globalThis as { document?: Document }).document?.createElement('div') ?? ({} as HTMLElement);

  it('provides a maskAttributeFn by default (fail-closed) that redacts user-content attributes', () => {
    const { maskAttributeFn } = resolveReplayMaskingOptions();
    expect(typeof maskAttributeFn).toBe('function');
    expect(maskAttributeFn?.('placeholder', 'you@host.com', el())).toBe('************');
    expect(maskAttributeFn?.('title', 'Secret', el())).toBe('******');
    expect(maskAttributeFn?.('aria-label', 'Email', el())).toBe('*****');
  });

  it('leaves structural attributes (class/id/type) untouched', () => {
    const { maskAttributeFn } = resolveReplayMaskingOptions();
    expect(maskAttributeFn?.('class', 'btn primary', el())).toBe('btn primary');
    expect(maskAttributeFn?.('id', 'submit', el())).toBe('submit');
    expect(maskAttributeFn?.('type', 'text', el())).toBe('text');
  });

  it('is case-insensitive on the attribute name', () => {
    const { maskAttributeFn } = resolveReplayMaskingOptions();
    expect(maskAttributeFn?.('PLACEHOLDER', 'abcd', el())).toBe('****');
  });

  it('still masks attributes on EXPLICITLY marked elements when maskAllText is off', () => {
    // The coupling to maskAllText is deliberate for DEFAULTS, but `.bugsee-mask` is an instruction, not a
    // default — ignoring it there leaked `data-ssn` off an element the app had explicitly marked.
    const mask = resolveReplayMaskingOptions({ maskAllText: false }).maskAttributeFn as (
      k: string,
      v: string,
      el: unknown,
    ) => string;
    // `closest`, not `matches` — the mark covers the subtree, so a descendant of a marked container is
    // masked too. `closest` returns the marked ANCESTOR (or the element itself), hence a node, not a bool.
    const marked = { closest: (sel: string) => (sel.includes('bugsee-mask') ? {} : null) };
    const plain = { closest: () => null };
    expect(mask('data-ssn', '123-45-6789', marked)).toBe('***********');
    expect(mask('data-ssn', '123-45-6789', plain)).toBe('123-45-6789');
  });

  it('passes the URL attributes the recorder now hands over, absolute (fork P19)', () => {
    const { maskAttributeFn } = resolveReplayMaskingOptions();
    const tag = (tagName: string) => ({ tagName: tagName.toUpperCase() }) as unknown as HTMLElement;
    for (const [name, tagName] of [
      ['href', 'a'],
      ['src', 'img'],
      ['srcset', 'img'],
      ['xlink:href', 'use'],
      ['style', 'div'],
    ] as const) {
      expect(maskAttributeFn?.(name, 'https://x.test/a.png', tag(tagName)), name).toBe(
        'https://x.test/a.png',
      );
    }
    // `background` and `data` are URLs only where the recorder makes them absolute; replay needs them there.
    for (const tagName of ['table', 'td', 'th']) {
      expect(maskAttributeFn?.('background', 'https://x.test/bg.png', tag(tagName)), tagName).toBe(
        'https://x.test/bg.png',
      );
    }
    expect(maskAttributeFn?.('data', 'https://x.test/doc.pdf', tag('object'))).toBe(
      'https://x.test/doc.pdf',
    );
  });

  it('masks `background` and `data` where they are not a URL, and when the element cannot be read', () => {
    const { maskAttributeFn } = resolveReplayMaskingOptions();
    const tag = (tagName: string) => ({ tagName }) as unknown as HTMLElement;
    expect(maskAttributeFn?.('data', 'jane@x.test', tag('X-CARD'))).toBe('***********');
    expect(maskAttributeFn?.('background', 'jane', tag('DIV'))).toBe('****');
    expect(maskAttributeFn?.('data', 'jane', {} as HTMLElement)).toBe('****');
    expect(maskAttributeFn?.('data', 'jane', undefined as unknown as HTMLElement)).toBe('****');
    const throwing = {
      get tagName(): string {
        throw new Error('detached');
      },
    } as unknown as HTMLElement;
    expect(maskAttributeFn?.('data', 'jane', throwing)).toBe('****');
  });

  it('with maskAllText off, an attribute that passes anyway costs no ancestor walk, and the rest still masks', () => {
    const mask = resolveReplayMaskingOptions({ maskAllText: false }).maskAttributeFn as (
      k: string,
      v: string,
      el: unknown,
    ) => string;
    let walks = 0;
    const marked = {
      tagName: 'OBJECT',
      closest: (sel: string) => {
        walks++;
        return sel.includes('bugsee-mask') ? {} : null;
      },
    };
    expect(mask('src', 'https://x.test/a.png', marked)).toBe('https://x.test/a.png');
    expect(mask('data', 'https://x.test/doc.pdf', marked)).toBe('https://x.test/doc.pdf');
    expect(walks).toBe(0);
    expect(mask('data-ssn', '123', marked)).toBe('***');
    expect(walks).toBe(1);
    // `data` off an `<object>` is not structural: under the mark it masks.
    expect(mask('data', 'jane', { ...marked, tagName: 'DIV' })).toBe('****');
  });
});
