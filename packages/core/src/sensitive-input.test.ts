import { describe, expect, it, vi } from 'vitest';
import {
  BUGSEE_BLOCK_SELECTOR,
  BUGSEE_MASK_SELECTOR,
  isInsideLatchedSensitiveInput,
  isLatchedSensitiveInput,
  isSensitiveInput,
  isSensitiveInputType,
  latchSensitiveInput,
  latchSensitiveInputWhile,
  latchSensitiveTypeFlip,
  RRWEB_MARKER_SELECTOR,
  SENSITIVE_INPUT_MATCHERS,
  SENSITIVE_INPUT_SELECTOR,
  wasLatchedSensitiveInput,
} from './sensitive-input';

/** A duck-typed element whose `matches` is a real (tiny) selector evaluator over the fixture's attrs. */
const el = (attrs: Record<string, string>, throwOnMatch = false) => ({
  matches(selector: string): boolean {
    if (throwOnMatch) throw new Error('bad selector');
    // Evaluate the comma-joined matcher list the same way a browser would for the operators we use.
    return selector.split(',').some((raw) => {
      const m = /^\[([a-z-]+)(?:([*~]?=)"([^"]*)"( i)?)?\]$/.exec(raw.trim());
      if (m === null) return false;
      const [, name, op, wanted] = m;
      const value = attrs[name as string];
      if (value === undefined) return false;
      if (op === undefined) return true; // presence matcher, e.g. [data-rr-is-password]
      const hay = value.toLowerCase();
      const needle = (wanted as string).toLowerCase();
      if (op === '*=') return hay.includes(needle);
      if (op === '~=') return hay.split(/\s+/).includes(needle);
      return hay === needle;
    });
  },
});

describe('the shared sensitive-input definition', () => {
  it('is ONE frozen list, and the selector is exactly that list', () => {
    expect(Object.isFrozen(SENSITIVE_INPUT_MATCHERS)).toBe(true);
    expect(SENSITIVE_INPUT_SELECTOR).toBe(SENSITIVE_INPUT_MATCHERS.join(','));
  });

  it('covers every field class the SDK treats as secret', () => {
    expect([...SENSITIVE_INPUT_MATCHERS]).toStrictEqual([
      '[type="password" i]',
      '[type="tel" i]',
      '[type="hidden" i]',
      '[autocomplete*="password" i]',
      '[autocomplete*="cc-" i]',
      '[autocomplete~="one-time-code" i]',
      '[data-rr-is-password]',
    ]);
  });

  it('every matcher is attribute-only, so a consumer can prefix it with an element name', () => {
    for (const m of SENSITIVE_INPUT_MATCHERS) expect(m.startsWith('[')).toBe(true);
  });

  it.each([
    ['password field', { type: 'password' }],
    ['UPPERCASE password field', { type: 'PASSWORD' }],
    ['phone field', { type: 'tel' }],
    ['hidden (CSRF / anti-forgery token) field', { type: 'hidden' }],
    ['UPPERCASE hidden field', { type: 'HIDDEN' }],
    ['new-password autocomplete', { autocomplete: 'new-password' }],
    ['uppercase card number', { autocomplete: 'CC-NUMBER' }],
    ['token-list one-time-code', { autocomplete: 'webauthn one-time-code' }],
    ["rrweb's was-a-password stamp", { 'data-rr-is-password': '' }],
  ])('classifies a %s as sensitive', (_label, attrs) => {
    expect(isSensitiveInput(el(attrs))).toBe(true);
  });

  it.each([
    ['plain text field', { type: 'text' }],
    ['search field', { type: 'search' }],
    ['a username autocomplete', { autocomplete: 'username' }],
    ['an unrelated element', {}],
  ])('does NOT classify a %s as sensitive', (_label, attrs) => {
    expect(isSensitiveInput(el(attrs))).toBe(false);
  });

  it('is fail-CLOSED: a node whose matches() throws is treated as sensitive', () => {
    expect(isSensitiveInput(el({ type: 'text' }, true))).toBe(true);
  });

  // A `matches`-only predicate is one missing method away from reporting a password field as ordinary.
  // Real Elements always have `matches`, but instrumented / proxied / partially-stubbed DOMs do not, and
  // the answer there must not be "not secret". The `type` family is therefore ALSO read structurally,
  // straight off the node — derived from the same matcher list, so there is still only one definition.
  it.each([
    ['password', { type: 'password' }],
    ['PASSWORD (case-insensitive)', { type: 'PASSWORD' }],
    ['tel', { type: 'tel' }],
    ['hidden', { type: 'hidden' }],
  ])('classifies a %s field with NO matches() method as sensitive', (_label, node) => {
    expect(isSensitiveInput(node)).toBe(true);
  });

  it('does not over-claim structurally: a text field with no matches() is not sensitive', () => {
    expect(isSensitiveInput({ type: 'text' })).toBe(false);
    expect(isSensitiveInput({ type: 7 })).toBe(false);
  });

  it('the structural type set is DERIVED from the matcher list, never hand-written', () => {
    // Every `[type="X" i]` matcher must have a structural counterpart: adding one to the list must not
    // silently leave the no-`matches` path behind.
    const declared = SENSITIVE_INPUT_MATCHERS.flatMap((m) => {
      const parsed = /^\[type="([^"]+)" i\]$/.exec(m);
      return parsed === null ? [] : [parsed[1] as string];
    });
    expect(declared.length).toBeGreaterThan(0);
    for (const type of declared) expect(isSensitiveInput({ type })).toBe(true);
  });

  it('a structurally-sensitive node wins even when matches() says no', () => {
    expect(isSensitiveInput({ type: 'password', matches: () => false })).toBe(true);
  });

  it('is not sensitive for a non-element (no matches method), null or undefined', () => {
    expect(isSensitiveInput({})).toBe(false);
    expect(isSensitiveInput(null)).toBe(false);
    expect(isSensitiveInput(undefined)).toBe(false);
    expect(isSensitiveInput('a string')).toBe(false);
  });
});

describe('replay opt-in marker selectors', () => {
  it('are the documented Bugsee-namespaced class + data-attribute pairs', () => {
    expect(BUGSEE_MASK_SELECTOR).toBe('.bugsee-mask,[data-bugsee-mask]');
    expect(BUGSEE_BLOCK_SELECTOR).toBe('.bugsee-block,[data-bugsee-block]');
    expect(RRWEB_MARKER_SELECTOR).toBe('.rr-block,.rr-mask');
  });
});

describe('isSensitiveInputType', () => {
  it.each(['password', 'PASSWORD', 'tel', 'Hidden'])('is true for %s', (v) => {
    expect(isSensitiveInputType(v)).toBe(true);
  });
  it.each(['text', 'search', '', null, undefined, 5, {}])('is false for %s', (v) => {
    expect(isSensitiveInputType(v)).toBe(false);
  });
  it('agrees with isSensitiveInput on every derived type (one definition)', () => {
    for (const t of ['password', 'tel', 'hidden', 'text']) {
      expect(isSensitiveInputType(t)).toBe(isSensitiveInput({ type: t }));
    }
  });
});

/** A mutable element whose `matches` evaluates the shared selector against the CURRENT `type`, plus `.bugsee-show`. */
const live = (type: string, show = false) => {
  const node = {
    type,
    show,
    matches(selector: string): boolean {
      if (selector === '.bugsee-show') return node.show;
      return selector.split(',').some((m) => m === `[type="${node.type}" i]`);
    },
  };
  return node;
};

describe('wasLatchedSensitiveInput (the raw membership, no opt-out)', () => {
  it('is false for a node never latched and for a primitive', () => {
    expect(wasLatchedSensitiveInput(live('text'))).toBe(false);
    expect(wasLatchedSensitiveInput('x')).toBe(false);
    expect(wasLatchedSensitiveInput(undefined)).toBe(false);
  });

  it('is true once latched, `.bugsee-show` or not (replay has no input opt-out)', () => {
    const field = live('text', true);
    latchSensitiveInput(field);
    expect(isLatchedSensitiveInput(field)).toBe(false); // the opt-out releases it for the browser sources
    expect(wasLatchedSensitiveInput(field)).toBe(true); // replay still holds it
  });
});

describe('isInsideLatchedSensitiveInput (a latched wrapper covers what it holds, #803 item 8)', () => {
  type Tree = { parentNode?: Tree | null; host?: Tree | null; matches?: (s: string) => boolean };
  const child = (parent: Tree | null, extra: Tree = {}): Tree => ({ parentNode: parent, ...extra });

  it('is false for a node nothing around it latched, and for primitives', () => {
    expect(isInsideLatchedSensitiveInput(child(child(null)))).toBe(false);
    expect(isInsideLatchedSensitiveInput('x')).toBe(false);
    expect(isInsideLatchedSensitiveInput(undefined)).toBe(false);
  });

  it('is true for a latched node itself', () => {
    const node = child(null);
    latchSensitiveInput(node);
    expect(isInsideLatchedSensitiveInput(node)).toBe(true);
  });

  it('is true for a node whose ancestor, near or far, is latched', () => {
    const wrapper = child(child(null));
    latchSensitiveInput(wrapper);
    expect(isInsideLatchedSensitiveInput(child(wrapper))).toBe(true);
    expect(isInsideLatchedSensitiveInput(child(child(child(wrapper))))).toBe(true);
  });

  it('crosses a shadow root through its host', () => {
    const host = child(null);
    latchSensitiveInput(host);
    const root = { host, parentNode: null } as Tree;
    expect(isInsideLatchedSensitiveInput(child(root))).toBe(true);
  });

  it('does not look sideways: a latched sibling latches nothing', () => {
    const parent = child(null);
    const sibling = child(parent);
    latchSensitiveInput(sibling);
    expect(isInsideLatchedSensitiveInput(child(parent))).toBe(false);
  });

  it('honours the .bugsee-show opt-out of the latched wrapper', () => {
    const wrapper = live('text', true) as unknown as Tree;
    latchSensitiveInput(wrapper);
    expect(isInsideLatchedSensitiveInput(child(wrapper))).toBe(false);
  });

  it('a lapsed lease on the wrapper releases what is inside', () => {
    const wrapper = child(null);
    let secret = true;
    latchSensitiveInputWhile(wrapper, () => secret);
    expect(isInsideLatchedSensitiveInput(child(wrapper))).toBe(true);
    secret = false;
    expect(isInsideLatchedSensitiveInput(child(wrapper))).toBe(false);
  });

  it('climbs a deep tree up to its bound (10,000 ancestors); a longer chain fails closed', () => {
    const top = child(null);
    latchSensitiveInput(top);
    let node: Tree = top;
    for (let i = 0; i < 9_999; i += 1) node = child(node);
    expect(isInsideLatchedSensitiveInput(node)).toBe(true); // the 10,000th node up, latched
    // an unlatched chain that ends within the bound is not latched ...
    let plain: Tree = child(null);
    for (let i = 0; i < 9_999; i += 1) plain = child(plain);
    expect(isInsideLatchedSensitiveInput(plain)).toBe(false);
    // ... one past it is given up on, and a node that cannot be shown to be outside a latch counts as inside
    expect(isInsideLatchedSensitiveInput(child(plain))).toBe(true);
  });

  it('uses the platform getters bound at load: a field named parentNode cannot clobber the walk', async () => {
    const wrapper = { tag: 'wrapper' };
    const form = { tag: 'form' };
    const link = { tag: 'a' };
    const parents = new Map<unknown, unknown>([
      [form, wrapper],
      [link, form],
    ]);
    class Node {
      get parentNode(): unknown {
        return parents.get(this);
      }
    }
    class ShadowRoot {
      get host(): unknown {
        return undefined;
      }
    }
    vi.stubGlobal('Node', Node);
    vi.stubGlobal('ShadowRoot', ShadowRoot);
    try {
      vi.resetModules();
      const fresh = await import('./sensitive-input');
      fresh.latchSensitiveInput(wrapper);
      // the real parent comes from the getter; the property on the object is a clobbering field
      const realForm = Object.setPrototypeOf({ parentNode: { clobbered: true } }, Node.prototype);
      parents.set(realForm, wrapper);
      expect(fresh.isInsideLatchedSensitiveInput(realForm)).toBe(true);
      // and a node the getter cannot read (not a Node) falls back to the property
      expect(fresh.isInsideLatchedSensitiveInput({ parentNode: wrapper })).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a shadow root is left through the platform host getter', async () => {
    const host = {};
    class Node {}
    class ShadowRoot {
      get host(): unknown {
        return host;
      }
    }
    vi.stubGlobal('Node', Node);
    vi.stubGlobal('ShadowRoot', ShadowRoot);
    try {
      vi.resetModules();
      const fresh = await import('./sensitive-input');
      fresh.latchSensitiveInput(host);
      const root = Object.create(ShadowRoot.prototype);
      Object.defineProperty(root, 'host', { value: {} }); // a page's own `host` on the root: the getter is the truth
      expect(fresh.isInsideLatchedSensitiveInput({ parentNode: root })).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a getter of the wrong kind of node throws (as the platform ones do): the property is read instead', async () => {
    const wrapper = {};
    class Node {
      get parentNode(): unknown {
        if (!(this instanceof Node)) throw new TypeError('Illegal invocation');
        return undefined;
      }
    }
    class ShadowRoot {
      get host(): unknown {
        if (!(this instanceof ShadowRoot)) throw new TypeError('Illegal invocation');
        return undefined;
      }
    }
    vi.stubGlobal('Node', Node);
    vi.stubGlobal('ShadowRoot', ShadowRoot);
    try {
      vi.resetModules();
      const fresh = await import('./sensitive-input');
      fresh.latchSensitiveInput(wrapper);
      expect(fresh.isInsideLatchedSensitiveInput({ parentNode: wrapper })).toBe(true);
      expect(fresh.isInsideLatchedSensitiveInput({ host: wrapper })).toBe(true);
      expect(fresh.isInsideLatchedSensitiveInput({})).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a host where reading Node throws still loads (no platform getters: the properties are read)', async () => {
    Object.defineProperty(globalThis, 'Node', {
      configurable: true,
      get() {
        throw new Error('no Node for you');
      },
    });
    try {
      vi.resetModules();
      const fresh = await import('./sensitive-input');
      const wrapper = {};
      fresh.latchSensitiveInput(wrapper);
      expect(fresh.isInsideLatchedSensitiveInput({ parentNode: wrapper })).toBe(true);
    } finally {
      delete (globalThis as { Node?: unknown }).Node;
    }
  });

  it('a lease on a node that is not an input turns the walk on too', async () => {
    vi.resetModules();
    const fresh = await import('./sensitive-input');
    const wrapper = { localName: 'span' };
    fresh.latchSensitiveInputWhile(wrapper, () => true);
    expect(fresh.isInsideLatchedSensitiveInput({ parentNode: wrapper })).toBe(true);
  });

  it('climbs `parentNode` before `host`: an <a>/<area> has a string `host` of its own', () => {
    const wrapper = child(null);
    latchSensitiveInput(wrapper);
    const link = child(wrapper, { host: 'example.com' as unknown as Tree });
    expect(isInsideLatchedSensitiveInput(child(link))).toBe(true);
  });

  it('a node that cannot be walked (a throwing getter) counts as latched: fail closed', () => {
    latchSensitiveInput(child(null)); // a wrapper latched: the walk is on
    const hostile = {
      get parentNode(): never {
        throw new Error('hostile');
      },
    };
    expect(isInsideLatchedSensitiveInput(hostile)).toBe(true);
  });

  it('does not climb at all until a node other than an input has been latched', async () => {
    vi.resetModules();
    const fresh = await import('./sensitive-input');
    const field = { localName: 'input', parentNode: null as unknown };
    fresh.latchSensitiveInput(field);
    const inner = { localName: 'input', parentNode: field };
    expect(fresh.isInsideLatchedSensitiveInput(field)).toBe(true);
    expect(fresh.isInsideLatchedSensitiveInput(inner)).toBe(false); // no wrapper latched: no climb
    fresh.latchSensitiveInput({ localName: 'span' });
    expect(fresh.isInsideLatchedSensitiveInput(inner)).toBe(true); // a wrapper latched: the climb is on
  });

  it('a latched node whose localName cannot be read counts as a wrapper (the walk is on)', async () => {
    vi.resetModules();
    const fresh = await import('./sensitive-input');
    const unreadable = new Proxy(
      {},
      {
        get() {
          throw new Error('revoked');
        },
      },
    );
    fresh.latchSensitiveInput(unreadable);
    expect(fresh.isInsideLatchedSensitiveInput({ parentNode: unreadable })).toBe(true);
  });

  it('stops at a cyclic parent chain instead of looping, and fails closed', () => {
    const a: Tree = {};
    const b: Tree = { parentNode: a };
    a.parentNode = b;
    expect(isInsideLatchedSensitiveInput(a)).toBe(true);
  });
});

describe('the show-password latch', () => {
  it('keeps a password field sensitive after its type flips to text', () => {
    const field = live('password');
    expect(isSensitiveInput(field)).toBe(true);
    field.type = 'text';
    expect(isSensitiveInput(field)).toBe(true);
  });

  it('does not latch a field that never was sensitive', () => {
    const field = live('text');
    expect(isSensitiveInput(field)).toBe(false);
    expect(isLatchedSensitiveInput(field)).toBe(false);
  });

  it('`.bugsee-show` releases the latch, and removing it re-secures the field', () => {
    const field = live('password');
    isSensitiveInput(field);
    field.type = 'text';
    field.show = true;
    expect(isSensitiveInput(field)).toBe(false);
    field.show = false;
    expect(isSensitiveInput(field)).toBe(true);
  });

  it('`.bugsee-show` never releases a field that is sensitive RIGHT NOW (only the latch has an opt-out)', () => {
    const field = live('password', true);
    expect(isSensitiveInput(field)).toBe(true);
    field.type = 'tel';
    expect(isSensitiveInput(field)).toBe(true);
  });

  it('survives text -> password -> text', () => {
    const field = live('text');
    expect(isSensitiveInput(field)).toBe(false);
    field.type = 'password';
    expect(isSensitiveInput(field)).toBe(true);
    field.type = 'text';
    expect(isSensitiveInput(field)).toBe(true);
  });

  it('is keyed on the element object itself, so it does not depend on its position or attributes', () => {
    const field = live('password');
    latchSensitiveInput(field);
    field.type = 'text';
    // (the real detach + re-insert, on a real DOM, is asserted in @bugsee/browser sensitive-latch.dom.test.ts)
    expect(isLatchedSensitiveInput(field)).toBe(true);
  });

  it('latches from a type mutation record whose old value was sensitive', () => {
    const field = live('text');
    expect(
      latchSensitiveTypeFlip({ attributeName: 'type', oldValue: 'PASSWORD', target: field }),
    ).toBe(true);
    expect(isSensitiveInput(field)).toBe(true);
  });

  it.each([
    ['another attribute', { attributeName: 'class', oldValue: 'password' }],
    ['a benign old type', { attributeName: 'type', oldValue: 'text' }],
    ['a missing old value', { attributeName: 'type', oldValue: null }],
  ])('does not latch from a record with %s', (_n, rec) => {
    const field = live('text');
    expect(latchSensitiveTypeFlip({ ...rec, target: field })).toBe(false);
    expect(isSensitiveInput(field)).toBe(false);
  });

  it.each([null, undefined, 'x', 5])('ignores a non-object target %s', (target) => {
    expect(latchSensitiveTypeFlip({ attributeName: 'type', oldValue: 'password', target })).toBe(
      false,
    );
    latchSensitiveInput(target);
    expect(isLatchedSensitiveInput(target)).toBe(false);
  });

  it('fails closed when the opt-out check cannot run: a throwing or missing `matches` stays latched', () => {
    const throwing = {
      type: 'text',
      matches: () => {
        throw new Error('x');
      },
    };
    latchSensitiveInput(throwing);
    expect(isLatchedSensitiveInput(throwing)).toBe(true);
    const bare = { type: 'text' };
    latchSensitiveInput(bare);
    expect(isSensitiveInput(bare)).toBe(true);
  });

  it('latches a function-valued host object too', () => {
    const fn = Object.assign(() => undefined, { type: 'text' });
    latchSensitiveInput(fn);
    expect(isLatchedSensitiveInput(fn)).toBe(true);
  });
});

describe('a latch under a lease (#803 item 3)', () => {
  it('holds while the predicate says so, and is released the first time it does not (both reads agree)', () => {
    let stays = true;
    const field = live('text');
    latchSensitiveInputWhile(field, () => stays);
    expect(isLatchedSensitiveInput(field)).toBe(true);
    expect(wasLatchedSensitiveInput(field)).toBe(true);
    stays = false;
    expect(isLatchedSensitiveInput(field)).toBe(false);
    expect(wasLatchedSensitiveInput(field)).toBe(false);
    stays = true;
    expect(isLatchedSensitiveInput(field)).toBe(false); // released for good: the predicate is not asked again
  });

  it('a predicate that throws keeps the latch (fail closed)', () => {
    const field = live('text');
    latchSensitiveInputWhile(field, () => {
      throw new Error('unreadable');
    });
    expect(isLatchedSensitiveInput(field)).toBe(true);
  });

  it('a permanent latch outranks a lease, whichever came first', () => {
    const a = live('text');
    latchSensitiveInput(a);
    latchSensitiveInputWhile(a, () => false);
    expect(isLatchedSensitiveInput(a)).toBe(true); // the lease did not downgrade it
    const b = live('text');
    latchSensitiveInputWhile(b, () => false);
    latchSensitiveInput(b);
    expect(isLatchedSensitiveInput(b)).toBe(true); // the lease is gone
  });

  it('a newer lease replaces the older predicate', () => {
    const field = live('text');
    latchSensitiveInputWhile(field, () => false);
    latchSensitiveInputWhile(field, () => true);
    expect(isLatchedSensitiveInput(field)).toBe(true);
  });

  it('a type flip record, or a live secret type, makes a leased latch permanent', () => {
    const flipped = live('text');
    latchSensitiveInputWhile(flipped, () => false);
    expect(
      latchSensitiveTypeFlip({ attributeName: 'type', oldValue: 'password', target: flipped }),
    ).toBe(true);
    expect(isLatchedSensitiveInput(flipped)).toBe(true);
    const turned = live('text');
    latchSensitiveInputWhile(turned, () => false);
    turned.type = 'password';
    expect(isSensitiveInput(turned)).toBe(true); // asking latches it for good
    turned.type = 'text';
    expect(isLatchedSensitiveInput(turned)).toBe(true);
  });

  it('ignores a primitive', () => {
    latchSensitiveInputWhile('x', () => true);
    expect(isLatchedSensitiveInput('x')).toBe(false);
  });
});
