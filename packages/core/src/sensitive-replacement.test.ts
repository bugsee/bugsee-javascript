import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isLatchedSensitiveInput,
  isLatchLeased,
  isSensitiveInput,
  latchSensitiveInput,
} from './sensitive-input';
import {
  forgetRecentReplacements,
  latchSensitiveReplacements,
  openShadowRootsIn,
  rememberedReplacementCount,
  useReplacementClock,
} from './sensitive-replacement';

// The module under test keeps the Map `entries` it finds when it loads, so what counts its walks is put there before the import
// (`keys` too: the module walks with it, and a count must see that).
const walkCalls = vi.hoisted(() => {
  const log: { books?: unknown[] } = {};
  for (const name of ['keys', 'entries'] as const) {
    const real = Map.prototype[name] as (this: unknown) => never;
    Map.prototype[name] = function (this: Map<unknown, unknown>) {
      log.books?.push(this);
      return Reflect.apply(real, this, []);
    } as never;
  }
  return log;
});

// The window clock is driven by hand: `advance(ms)` moves it, nothing else does.
let tick = 0;
const empties = (n: number) => Array.from({ length: n }, () => div());
const advance = (ms: number): void => {
  tick += ms;
};
beforeEach(() => {
  tick = 0;
  useReplacementClock(() => tick);
  forgetRecentReplacements();
});
afterEach(() => useReplacementClock(undefined));

// #773: a "show password" toggle implemented by REPLACING the input (conditional rendering with different keys, cloneNode,
// outerHTML) produces a fresh `type=text` element the identity-keyed latch never saw. When a secret field is removed and a
// new input appears in the same mutation batch, the new one inherits the latch (fail closed).

type Attrs = Record<string, string>;
interface Fake {
  shadowRoot?: Fake | null;
  nodeType: number;
  localName: string;
  type: string;
  attrs: Attrs;
  inner: Fake[];
  children: Fake[];
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): Fake[];
  querySelector?: (selector: string) => unknown;
}
const evaluate = (attrs: Attrs, selector: string): boolean =>
  selector.split(',').some((raw) => {
    const m = /^\[([a-z-]+)(?:([*~]?=)"([^"]*)"( i)?)?\]$/.exec(raw.trim());
    if (m === null) return false;
    const [, name, op, wanted] = m;
    const value = attrs[name as string];
    if (value === undefined) return false;
    if (op === undefined) return true;
    const hay = value.toLowerCase();
    const needle = (wanted as string).toLowerCase();
    if (op === '*=') return hay.includes(needle);
    if (op === '~=') return hay.split(/\s+/).includes(needle);
    return hay === needle;
  });
const make = (localName: string, attrs: Attrs = {}, inner: Fake[] = []): Fake => ({
  nodeType: 1,
  localName,
  type: attrs.type ?? '',
  attrs,
  inner,
  children: inner,
  matches: (selector) => evaluate(attrs, selector),
  getAttribute: (name) => attrs[name] ?? null,
  querySelector(selector: string) {
    return (this as Fake).querySelectorAll(selector)[0] ?? null;
  },
  querySelectorAll: (selector: string) => {
    const out: Fake[] = [];
    const notTyped = [
      'hidden',
      'checkbox',
      'radio',
      'button',
      'submit',
      'reset',
      'image',
      'file',
      'range',
      'color',
    ];
    const pick = (c: Fake): boolean => {
      if (selector === '*') return true;
      if (selector.startsWith('input:not(')) {
        // the real TEXT_CONTROLS, as far as a fake can read it: typed controls that a person can see
        const seen =
          !('hidden' in c.attrs) &&
          (c.attrs['aria-hidden'] ?? '').toLowerCase() !== 'true' &&
          !/display:\s*none/i.test(c.attrs.style ?? '');
        return (
          seen &&
          ((c.localName === 'input' && !notTyped.includes((c.attrs.type ?? '').toLowerCase())) ||
            c.localName === 'select' ||
            c.localName === 'textarea')
        );
      }
      if (selector.startsWith('form,')) {
        // the real FORM_OR_SUBMIT, one part at a time: `form`, `input[type=submit i]`, `button[type=submit i]`
        return selector.split(',').some((part) => {
          const m = /^([a-z]+)(?:\[type=([a-z]+) i\])?$/.exec(part);
          return (
            m !== null &&
            c.localName === m[1] &&
            (m[2] === undefined || (c.attrs.type ?? '').toLowerCase() === m[2])
          );
        });
      }
      return c.localName === 'input';
    };
    const walk = (n: Fake) => {
      for (const c of n.inner) {
        if (pick(c)) out.push(c);
        walk(c);
      }
    };
    walk({ inner } as Fake);
    return out;
  },
});
const input = (attrs: Attrs = {}) => make('input', attrs);
const div = (...inner: Fake[]) => make('div', {}, inner);
const removal = (target: unknown, ...removed: unknown[]) => ({
  type: 'childList',
  target,
  removedNodes: removed,
  addedNodes: [] as unknown[],
});
const addition = (target: unknown, ...added: unknown[]) => ({
  type: 'childList',
  target,
  addedNodes: added,
  removedNodes: [] as unknown[],
});
const secret = () => input({ type: 'password' });

describe('a replaced secret field hands its latch to the new input (#773)', () => {
  it('a password input removed and a text input added to the SAME parent: the new one is latched', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const out = latchSensitiveReplacements([removal(parent, secret()), addition(parent, next)]);
    expect(out).toEqual([next]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('works in either order (the addition record first)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next), removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a field LATCHED by an earlier toggle (now type=text) hands it on too', () => {
    const parent = div();
    const old = input({ type: 'text' });
    latchSensitiveInput(old);
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, old), addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a removed WRAPPER holding the secret field counts', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, div(div(secret()))), addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('several inputs added to the parent: each is latched (fail closed)', () => {
    const parent = div();
    const a = input({ type: 'text' });
    const b = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, a, b)]);
    expect(isLatchedSensitiveInput(a)).toBe(true);
    expect(isLatchedSensitiveInput(b)).toBe(true);
  });
});

describe('what is NOT a replacement (no over-masking)', () => {
  it('a removed field that was never secret hands nothing on', () => {
    const parent = div();
    const next = input({ type: 'text' });
    expect(
      latchSensitiveReplacements([
        removal(parent, input({ type: 'text' })),
        addition(parent, next),
      ]),
    ).toEqual([]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a removed hidden field (a CSRF token, never shown) hands nothing on', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, input({ type: 'hidden' })),
      addition(parent, next),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a secret field removed from ANOTHER parent hands nothing to an unrelated input', () => {
    const next = input({ type: 'text', name: 'city' });
    latchSensitiveReplacements([removal(div(), secret()), addition(div(), next)]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('nothing removed: an addition alone latches nothing', () => {
    const next = input({ type: 'text' });
    expect(latchSensitiveReplacements([addition(div(), next)])).toEqual([]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('an added non-input (a div, a text node, null) latches nothing and does not throw', () => {
    const parent = div();
    expect(
      latchSensitiveReplacements([
        removal(parent, secret()),
        addition(parent, div(), { nodeType: 3 }, null, undefined, 5),
      ]),
    ).toEqual([]);
  });

  it('attribute records and records with no node lists are ignored', () => {
    const parent = div();
    const next = input({ type: 'text' });
    expect(
      latchSensitiveReplacements([
        { type: 'attributes', target: parent, removedNodes: [secret()], addedNodes: [] },
        { type: 'childList', target: parent },
        { type: 'childList', target: parent, addedNodes: [next], removedNodes: null },
        { target: parent, addedNodes: [next], removedNodes: [] },
      ]),
    ).toEqual([]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('no records: nothing', () => {
    expect(latchSensitiveReplacements([])).toEqual([]);
  });
});

describe('the same field elsewhere in the batch is matched by id, name or autocomplete (a wrapper changed)', () => {
  const swap = (oldAttrs: Attrs, newAttrs: Attrs) => {
    const next = input(newAttrs);
    latchSensitiveReplacements([
      removal(div(), input({ type: 'password', ...oldAttrs })),
      addition(div(), next),
    ]);
    return isLatchedSensitiveInput(next);
  };

  it('the same id', () => expect(swap({ id: 'pw' }, { type: 'text', id: 'pw' })).toBe(true));
  it('the same name', () =>
    expect(swap({ name: 'password' }, { type: 'text', name: 'password' })).toBe(true));
  it('a shared autocomplete token, case-insensitively', () =>
    expect(
      swap(
        { autocomplete: 'current-password' },
        { type: 'text', autocomplete: 'Current-PASSWORD' },
      ),
    ).toBe(true));
  it('a token among several', () =>
    expect(
      swap(
        { autocomplete: 'section-x current-password' },
        { type: 'text', autocomplete: 'current-password' },
      ),
    ).toBe(true));
  it('a different id, name and autocomplete: not matched', () =>
    expect(
      swap(
        { id: 'a', name: 'b', autocomplete: 'c' },
        { type: 'text', id: 'x', name: 'y', autocomplete: 'z' },
      ),
    ).toBe(false));
  it.each([
    ['empty id', { id: '' }],
    ['empty name', { name: '' }],
    ['autocomplete off', { autocomplete: 'off' }],
    ['autocomplete on', { autocomplete: 'on' }],
    ['a section- prefix alone', { autocomplete: 'section-login' }],
  ])('%s never matches', (_label, shared) =>
    expect(swap(shared, { type: 'text', ...shared })).toBe(false));
});

describe('an added WRAPPER', () => {
  it('a wrapper with ONE input, added to the parent the secret left: that input is latched', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, div(div(next)))]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a wrapper with several inputs: EVERY one is latched (a swapped form component, fail closed)', () => {
    const parent = div();
    const a = input({ type: 'text', name: 'first' });
    const b = input({ type: 'text', name: 'last' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, div(a, b))]);
    expect(isLatchedSensitiveInput(a)).toBe(true);
    expect(isLatchedSensitiveInput(b)).toBe(true);
  });

  it('a wrapper with several inputs added ELSEWHERE: only the one matching the removed secret', () => {
    const a = input({ type: 'text', name: 'first' });
    const b = input({ type: 'text', id: 'pw' });
    latchSensitiveReplacements([
      removal(div(), input({ type: 'password', id: 'pw' })),
      addition(div(), div(a, b)),
    ]);
    expect(isLatchedSensitiveInput(a)).toBe(false);
    expect(isLatchedSensitiveInput(b)).toBe(true);
  });

  it('a wrapper added elsewhere, with a single unrelated input: not latched', () => {
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(div(), secret()), addition(div(), div(next))]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });
});

describe('what it returns', () => {
  it('every replacement, newly latched or not (the latch is shared: another observer may have latched it first)', () => {
    const parent = div();
    const already = input({ type: 'text' });
    latchSensitiveInput(already);
    const fresh = input({ type: 'text' });
    const out = latchSensitiveReplacements([
      removal(parent, secret()),
      addition(parent, already, fresh),
    ]);
    expect(out).toEqual([already, fresh]);
  });

  it('a second consumer of the SAME batch gets the replacements back too (browser, replay and webview share the latch)', () => {
    const parent = div();
    const fresh = input({ type: 'text' });
    const batch = [removal(parent, secret()), addition(parent, fresh)];
    expect(latchSensitiveReplacements(batch)).toEqual([fresh]);
    expect(latchSensitiveReplacements(batch)).toEqual([fresh]);
  });

  it('accepts array-likes (a NodeList) for the node lists', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      {
        type: 'childList',
        target: parent,
        removedNodes: { 0: secret(), length: 1 },
        addedNodes: { 0: next, length: 1 },
      },
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });
});

describe('fail closed', () => {
  const throwing = (kind: 'getAttribute' | 'querySelectorAll' | 'type') => {
    const n = secret();
    if (kind === 'type') {
      Object.defineProperty(n, 'type', {
        get() {
          throw new Error('unreadable');
        },
      });
    } else {
      n[kind] = () => {
        throw new Error('unreadable');
      };
    }
    return n;
  };

  it.each([
    'querySelectorAll',
    'type',
  ] as const)('a removed node that cannot be read (%s) still marks its parent: inputs added there are latched', (kind) => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, throwing(kind)), addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an added input whose attributes cannot be read is latched (it may match)', () => {
    const next = input({ type: 'text' });
    next.getAttribute = () => {
      throw new Error('unreadable');
    };
    latchSensitiveReplacements([
      removal(div(), input({ type: 'password', id: 'pw' })),
      addition(div(), next),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an added wrapper whose query throws: the wrapper itself is latched when its parent lost a secret', () => {
    const parent = div();
    const wrapper = div();
    wrapper.querySelectorAll = () => {
      throw new Error('unreadable');
    };
    const out = latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
    expect(out).toEqual([wrapper]);
  });

  describe('the inputs of an unreadable wrapper, read the platform way (#803 item 8)', () => {
    const unreadableWrapper = () => {
      const wrapper = div();
      wrapper.querySelectorAll = () => {
        throw new Error('unreadable');
      };
      return wrapper;
    };
    type Query = (this: unknown, selector: string) => unknown[];
    /** The module as it loads on a host whose `Element.prototype.querySelectorAll` is `query` (the platform's method is bound at load). */
    const loadWith = async (element: unknown) => {
      vi.stubGlobal('Element', element);
      vi.resetModules();
      const replacement = await import('./sensitive-replacement');
      const latch = await import('./sensitive-input');
      replacement.useReplacementClock(() => tick);
      return { ...replacement, ...latch };
    };
    // a CONSTRUCTOR, as in a browser: vitest's own failure reporting does `error instanceof Element`, and a plain object there throws
    // inside the worker (the "Worker exited unexpectedly" a failing assertion under this stub used to cause)
    const elementWith = (query: Query | undefined) =>
      Object.assign(function Element() {}, { prototype: { querySelectorAll: query } });
    afterEach(() => vi.unstubAllGlobals());

    /** A platform read that answers for the wrapper only (any other node: no inputs). */
    const platformReadOf = (
      wrapper: () => unknown,
      inner: unknown,
      asked: [unknown, string][] = [],
    ): Query =>
      function (this: unknown, selector: string) {
        asked.push([this, selector]);
        return this === wrapper() ? [inner] : [];
      };

    it('reads the inputs of a wrapper whose own query throws the platform way, and latches them for good', async () => {
      const parent = div();
      const wrapper = unreadableWrapper();
      const inner = input({ type: 'text' });
      const asked: [unknown, string][] = [];
      const m = await loadWith(elementWith(platformReadOf(() => wrapper, inner, asked)));
      const out = m.latchSensitiveReplacements([
        removal(parent, secret()),
        addition(parent, wrapper),
      ]);
      expect(asked.some(([node, sel]) => node === wrapper && sel === 'input')).toBe(true);
      expect(out).toEqual([inner]);
      expect(m.isLatchedSensitiveInput(inner)).toBe(true);
      expect(m.isLatchLeased(inner)).toBe(false); // a lone field for a lone field: a toggle, for good
    });

    it('a wrapper whose own query was redefined to answer nothing cannot hide its inputs', async () => {
      const parent = div();
      const wrapper = div();
      wrapper.querySelectorAll = () => []; // the decoy: does not throw
      const inner = input({ type: 'text' });
      const m = await loadWith(elementWith(platformReadOf(() => wrapper, inner)));
      m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
      expect(m.isLatchedSensitiveInput(inner)).toBe(true);
    });

    it('uses the method the platform had at load: a page patching the prototype later cannot decoy it', async () => {
      const parent = div();
      const wrapper = unreadableWrapper();
      const inner = input({ type: 'text' });
      const proto = { querySelectorAll: platformReadOf(() => wrapper, inner) };
      const m = await loadWith(Object.assign(function Element() {}, { prototype: proto }));
      proto.querySelectorAll = () => []; // the page's decoy, after the SDK loaded
      m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
      expect(m.isLatchedSensitiveInput(inner)).toBe(true);
    });

    it('does not call the platform method on a node that is not an element (a removed text node would throw every time)', async () => {
      const query = vi.fn(() => []);
      const m = await loadWith(elementWith(query));
      const text = { nodeType: 3, data: 'hello' };
      m.latchSensitiveReplacements([removal(div(), text), addition(div(), text)]);
      expect(query).not.toHaveBeenCalled();
    });

    it('reads an element through the platform getter of nodeType when the host has one', async () => {
      const query = vi.fn(() => []);
      vi.stubGlobal(
        'Node',
        class {
          get nodeType() {
            return 1;
          }
        },
      );
      const m = await loadWith(elementWith(query));
      const el = Object.create({}, {});
      Object.setPrototypeOf(
        el,
        (globalThis as unknown as { Node: { prototype: object } }).Node.prototype,
      );
      Object.defineProperty(el, 'nodeType', { value: 3 }); // a page's own property: the getter is the truth
      m.latchSensitiveReplacements([removal(div(), el)]);
      expect(query.mock.contexts).toContain(el);
    });

    it('a node the platform nodeType getter rejects (not a Node) is judged by its own nodeType property', async () => {
      const inner = input({ type: 'text' });
      const query = vi.fn(function (this: unknown) {
        return this === wrapper ? [inner] : [];
      });
      vi.stubGlobal(
        'Node',
        class {
          get nodeType(): number {
            throw new TypeError('Illegal invocation');
          }
        },
      );
      const wrapper = unreadableWrapper(); // nodeType 1 of its own
      const m = await loadWith(elementWith(query));
      const parent = div();
      m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
      expect(query.mock.contexts).toContain(wrapper);
    });

    it('falls back to the own method of a node the platform method cannot read (not an Element)', async () => {
      const parent = div();
      const inner = input({ type: 'text' });
      const wrapper = div(inner); // a fake with its own working query
      const m = await loadWith(
        elementWith(() => {
          throw new TypeError('Illegal invocation');
        }),
      );
      m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
      expect(m.isLatchedSensitiveInput(inner)).toBe(true);
    });

    it('reading Node at load throws: the module still loads and judges elements by their own nodeType', async () => {
      Object.defineProperty(globalThis, 'Node', {
        configurable: true,
        get() {
          throw new Error('no Node for you');
        },
      });
      try {
        const inner = input({ type: 'text' });
        const wrapper = unreadableWrapper();
        const m = await loadWith(elementWith(() => [inner]));
        m.latchSensitiveReplacements([
          removal(div(), secret()),
          addition(div(), wrapper), // elsewhere: nothing to read
        ]);
        const parent = div();
        m.forgetRecentReplacements();
        m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
        expect(m.isLatchedSensitiveInput(inner)).toBe(true);
      } finally {
        delete (globalThis as { Node?: unknown }).Node;
      }
    });

    it('reading Element at load throws: the module still loads and reads the own method', async () => {
      Object.defineProperty(globalThis, 'Element', {
        configurable: true,
        get() {
          throw new Error('no Element for you');
        },
      });
      vi.resetModules();
      try {
        const m = await import('./sensitive-replacement');
        const l = await import('./sensitive-input');
        m.useReplacementClock(() => tick);
        const parent = div();
        const inner = input({ type: 'text' });
        m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, div(inner))]);
        expect(l.isLatchedSensitiveInput(inner)).toBe(true);
      } finally {
        delete (globalThis as { Element?: unknown }).Element;
      }
    });

    it('latches the wrapper alone when the platform read throws', async () => {
      const m = await loadWith(
        elementWith(() => {
          throw new Error('revoked');
        }),
      );
      const parent = div();
      const wrapper = unreadableWrapper();
      expect(
        m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]),
      ).toEqual([wrapper]);
    });

    it('latches the wrapper alone when the host has no Element', async () => {
      const m = await loadWith(undefined);
      const parent = div();
      const wrapper = unreadableWrapper();
      expect(
        m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]),
      ).toEqual([wrapper]);
    });

    it('latches the wrapper alone when Element has no querySelectorAll', async () => {
      const m = await loadWith(elementWith(undefined));
      const parent = div();
      const wrapper = unreadableWrapper();
      expect(
        m.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]),
      ).toEqual([wrapper]);
    });
  });

  it('an added wrapper whose query throws, elsewhere in the page: left alone', () => {
    const wrapper = div();
    wrapper.querySelectorAll = () => {
      throw new Error('unreadable');
    };
    expect(
      latchSensitiveReplacements([removal(div(), secret()), addition(div(), wrapper)]),
    ).toEqual([]);
  });
});

describe('a swap that lands in two batches (an animated swap)', () => {
  it('the addition first, the removal a moment later', () => {
    const parent = div();
    const next = input({ type: 'text' });
    expect(latchSensitiveReplacements([addition(parent, next)])).toEqual([]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
    expect(latchSensitiveReplacements([removal(parent, secret())])).toEqual([next]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the removal first, the addition a moment later', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a field matching the removed secret by id is latched from a later batch, anywhere', () => {
    const next = input({ type: 'text', id: 'pw' });
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    latchSensitiveReplacements([addition(div(), next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the other half is forgotten after the window', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    advance(1001);
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('is still remembered just inside the window', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    advance(1000);
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('every input-bearing added node is remembered, however many (#803 item a: a crowd cannot push the new field out)', () => {
    const parent = div();
    const adds = Array.from({ length: 70 }, () => input({ type: 'text' }));
    for (const a of adds) latchSensitiveReplacements([addition(parent, a)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    for (const a of adds) expect(isLatchedSensitiveInput(a)).toBe(true);
  });

  it('70 input-bearing nodes added in ONE batch are all remembered too', () => {
    const parent = div();
    const adds = Array.from({ length: 70 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...adds)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    for (const a of adds) expect(isLatchedSensitiveInput(a)).toBe(true);
  });

  it('forgetRecentReplacements drops both halves', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    forgetRecentReplacements();
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a text node or a primitive in addedNodes is not remembered or reported', () => {
    const parent = div();
    latchSensitiveReplacements([addition(parent, 5, null, { nodeType: 3 })]);
    expect(latchSensitiveReplacements([removal(parent, secret())])).toEqual([]);
  });
});

describe('an input whose sensitivity cannot be read', () => {
  it('is latched anyway when it lands where a secret left', () => {
    const parent = div();
    const next = input({ type: 'text' });
    Object.defineProperty(next, 'type', {
      get() {
        throw new Error('unreadable');
      },
    });
    next.matches = () => {
      throw new Error('unreadable');
    };
    expect(() =>
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, next)]),
    ).not.toThrow();
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });
});

describe('the window rolls, and the cap never cuts a batch', () => {
  it('a removal 990 ms after an unrelated batch still meets an addition 20 ms later', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(div(), input())]);
    advance(990);
    latchSensitiveReplacements([removal(parent, secret())]);
    advance(20);
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a lost key expires on its own', () => {
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    advance(1001);
    latchSensitiveReplacements([removal(div(), secret())]); // a fresh loss elsewhere
    const next = input({ type: 'text', id: 'pw' });
    latchSensitiveReplacements([addition(div(), next)]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a replacement followed by 70 text nodes in the SAME batch is still latched', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const text = Array.from({ length: 70 }, () => ({ nodeType: 3 }));
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, next, ...text)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('every consumer of a later removal gets the earlier addition back (the add-first swap, browser then replay)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    const removed = [removal(parent, secret())];
    expect(latchSensitiveReplacements(removed)).toEqual([next]); // the browser watch, first
    expect(latchSensitiveReplacements(removed)).toEqual([next]); // replay's stamp, which needs it back to stamp
  });

  it('a loss renewed 900 ms later keeps the parent lost for a further second', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    advance(900);
    latchSensitiveReplacements([removal(parent, secret())]);
    advance(600); // 1,500 ms after the first loss
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a key renewed 900 ms later keeps matching for a further second', () => {
    const next = input({ type: 'text', id: 'pw' });
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    advance(900);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    advance(600);
    latchSensitiveReplacements([addition(div(), next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an addition that arrives again has its time renewed', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    advance(900);
    latchSensitiveReplacements([addition(parent, next)]);
    advance(600);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });
});

describe('the remembered additions', () => {
  it('an addition expires on its own, and is kept at exactly the window', () => {
    const parent = div();
    const kept = input({ type: 'text' });
    const stale = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, stale)]);
    advance(1);
    latchSensitiveReplacements([addition(parent, kept)]);
    advance(1000); // stale is 1001 ms old, kept exactly 1000
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(stale)).toBe(false);
    expect(isLatchedSensitiveInput(kept)).toBe(true);
  });

  it('a node seen again is the newest for the cap', () => {
    const parent = div();
    const first = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, first)]);
    for (let i = 0; i < 63; i += 1) latchSensitiveReplacements([addition(parent, input())]);
    latchSensitiveReplacements([addition(parent, first)]); // seen again: now the newest
    for (let i = 0; i < 5; i += 1) latchSensitiveReplacements([addition(parent, input())]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(first)).toBe(true);
  });

  it('text nodes do not use up the cap', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      addition(parent, next, ...Array.from({ length: 70 }, () => ({ nodeType: 3 }))),
    ]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a bare input without querySelectorAll is remembered', () => {
    const parent = div();
    const next = { localName: 'input', type: 'text', getAttribute: () => null };
    latchSensitiveReplacements([addition(parent, next)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a NEW key lost from an already lost parent matches a remembered node again', () => {
    const parent = div();
    const elsewhere = input({ type: 'text', id: 'pw' });
    latchSensitiveReplacements([removal(parent, secret())]); // parent lost, no key
    latchSensitiveReplacements([addition(div(), elsewhere)]);
    expect(isLatchedSensitiveInput(elsewhere)).toBe(false);
    latchSensitiveReplacements([removal(parent, input({ type: 'password', id: 'pw' }))]);
    expect(isLatchedSensitiveInput(elsewhere)).toBe(true);
  });
});

describe('hostile and non-node values', () => {
  it('a primitive or null among the removed nodes is skipped', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      { type: 'childList', target: parent, removedNodes: [5, null, secret()], addedNodes: [next] },
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an added node whose properties throw on read is still remembered (it might hold an input)', () => {
    const parent = div();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('revoked');
        },
      },
    );
    latchSensitiveReplacements([addition(parent, hostile)]);
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(hostile);
  });
});

describe('the cap evicts nodes holding no input first (#773, review)', () => {
  it("CodeRabbit's scenario: the replacement is remembered, then a batch removes the password and adds 64 empty elements", () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]); // earlier batch, beside the password
    const batch = [removal(parent, secret()), addition(div(), ...empties(64))];
    expect(latchSensitiveReplacements(batch)).toEqual([next]); // the browser watch
    expect(latchSensitiveReplacements(batch)).toEqual([next]); // replay's stamp, which must still get it
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('empty elements are capped at 64 and never push out an older input-bearing one', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    const burst = empties(70);
    for (const e of burst) e.querySelector = (() => null) as never; // the trim-time probe, so `querySelectorAll` counts only the matching
    const scans = burst.map((e) => vi.spyOn(e, 'querySelectorAll'));
    for (const e of burst) latchSensitiveReplacements([addition(parent, e)]);
    latchSensitiveReplacements([removal(parent, secret())]); // matches every REMEMBERED node once
    expect(isLatchedSensitiveInput(next)).toBe(true);
    // the size: the cap of 64 counts the empties only (the input holder has its own), so exactly the 64 NEWEST empties remain
    const scanned = scans.map((spy) => spy.mock.calls.some(([selector]) => selector === 'input'));
    expect(scanned.filter(Boolean)).toHaveLength(64);
    expect(scanned.slice(0, 6).some(Boolean)).toBe(false);
    expect(scanned.slice(6).every(Boolean)).toBe(true);
  });

  it('a wrapper holding an input but with no querySelector survives a burst of empties (the querySelectorAll fallback)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, div(next))]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a wrapper holding an input survives a burst of empties (the querySelector form)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const wrapper = div(next);
    const query = vi.fn(() => next);
    wrapper.querySelector = query as never;
    latchSensitiveReplacements([addition(parent, wrapper)]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]);
    expect(query).toHaveBeenCalled();
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an empty element answered null by querySelector is evicted', () => {
    const parent = div();
    const empty = div();
    empty.querySelector = (() => null) as never;
    const scanned = vi.spyOn(empty, 'querySelectorAll');
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, empty)]);
    latchSensitiveReplacements([addition(parent, next, ...empties(63))]);
    latchSensitiveReplacements([addition(div(), div())]); // 66 entries: over the cap, empties go first
    latchSensitiveReplacements([removal(parent, secret())]); // matches every REMEMBERED node
    expect(isLatchedSensitiveInput(next)).toBe(true);
    expect(scanned.mock.calls.some(([selector]) => selector === 'input')).toBe(false); // `empty`, the oldest, was evicted: the removal never matched it (the shadow probe reads `*` only)
  });

  it('a bare input is itself an input although its own querySelector answers null (a real element does)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    next.querySelector = (() => null) as never;
    latchSensitiveReplacements([addition(parent, next)]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an unreadable node counts as holding an input and is kept over an empty one', () => {
    const parent = div();
    const hostile = new Proxy(
      { querySelectorAll: () => [] },
      {
        get(target, key) {
          if (key === 'querySelectorAll') return target.querySelectorAll;
          throw new Error('revoked');
        },
      },
    );
    latchSensitiveReplacements([addition(parent, hostile)]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]);
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(hostile);
  });
});

describe('replacements already returned survive the cap for the window (#803 item 10, from CodeRabbit on #802)', () => {
  it('64 input-bearing adds in the removal batch cannot push an earlier replacement out of a second consumer', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]); // the new field, beside the password
    const crowd = Array.from({ length: 64 }, () => input({ type: 'text' }));
    const batch = [removal(parent, secret()), addition(div(), ...crowd)];
    const browser = latchSensitiveReplacements(batch); // matches `next`, then trims it out of the adds
    const replay = latchSensitiveReplacements(batch);
    expect(browser).toContain(next);
    expect(replay).toContain(next); // without the returned set the oldest of all-input nodes is gone by now
  });

  it('is returned within the window and expires on its own', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next), removal(parent, secret())]);
    advance(900);
    expect(latchSensitiveReplacements([])).toContain(next); // still within the window
    advance(1001);
    expect(latchSensitiveReplacements([])).not.toContain(next);
  });

  it("the earlier field survives when the removal batch crowds 64 inputs into the SAME parent (the reviewer's variant)", () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]); // batch 1: the new field, before the password goes
    const crowd = Array.from({ length: 64 }, () => input({ type: 'text' }));
    const batch = [removal(parent, secret()), addition(parent, ...crowd)];
    const browser = latchSensitiveReplacements(batch);
    const replay = latchSensitiveReplacements(batch);
    expect(browser).toContain(next);
    expect(replay).toContain(next); // `next` is no longer in the adds: only the returned set holds it, and it outlives the crowd the batch re-derives
    for (const c of crowd) expect(replay).toContain(c);
  });

  it('65 wrapped rows in the removal batch do not push out the earlier field (the input is inside a wrapper, not an add of its own)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    const rows = Array.from({ length: 65 }, () => div(input({ type: 'text' })));
    const batch = [removal(parent, secret()), addition(parent, ...rows)];
    for (let consumer = 0; consumer < 3; consumer += 1) {
      expect(latchSensitiveReplacements(batch)).toContain(next);
    }
  });

  it('200 direct inputs in the removal batch do not push out the earlier field, for any consumer', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    const crowd = Array.from({ length: 200 }, () => input({ type: 'text' }));
    const batch = [removal(parent, secret()), addition(parent, ...crowd)];
    for (let consumer = 0; consumer < 3; consumer += 1) {
      const out = latchSensitiveReplacements(batch);
      expect(out).toContain(next);
      for (const c of crowd) expect(out).toContain(c);
    }
  });

  it('at the window edge: the field added at t=0 is still handed to the second consumer of a batch at t=1000', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    advance(1000);
    const batch = [
      removal(parent, secret()),
      addition(parent, div(...Array.from({ length: 64 }, () => input({ type: 'text' })))),
    ];
    expect(latchSensitiveReplacements(batch)).toContain(next);
    advance(1);
    expect(latchSensitiveReplacements(batch)).toContain(next);
  });

  it('returned replacements have no count bound: more than 4096 in one batch all survive, and the window expires them', () => {
    const parent = div();
    const adds = Array.from({ length: 5000 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, ...adds)]);
    const out = latchSensitiveReplacements([]);
    expect(out).toHaveLength(5000);
    expect(out).toContain(adds[0]);
    advance(1001);
    expect(latchSensitiveReplacements([])).toEqual([]);
  });

  it('whether a remembered node holds an input is decided once, not on every call', () => {
    const parent = div();
    const crowd = Array.from({ length: 70 }, () => div());
    const probes = crowd.map((c) => {
      const probe = vi.fn(() => ({})); // holds an input: stays remembered, so every later call is over the cap again
      c.querySelector = probe as never;
      return probe;
    });
    latchSensitiveReplacements([addition(parent, ...crowd)]); // over the cap of 64: each is classified now
    latchSensitiveReplacements([]);
    latchSensitiveReplacements([]);
    for (const probe of probes) expect(probe.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('past the input-bearing bound only input-bearing nodes are evicted, never the empties', () => {
    const parent = div();
    const empty = div();
    empty.querySelector = (() => null) as never;
    const scanned = vi.spyOn(empty, 'querySelectorAll');
    const adds = Array.from({ length: 9000 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, empty, ...adds)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(scanned).toHaveBeenCalled(); // the older empty is still remembered (and matched): only holders were evicted
  });

  it('the remembered input-bearing adds have a generous bound (256, oldest out), pinned exactly', () => {
    const parent = div();
    const adds = Array.from({ length: 300 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...adds)]); // no loss yet: only the adds remember them
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(256);
    expect(out).toContain(adds[44]); // the oldest kept
    expect(out).not.toContain(adds[43]); // the newest evicted
  });

  it.each([
    [256, true],
    [257, false],
  ])('%i remembered holders: the oldest is kept: %s', (count, kept) => {
    const parent = div();
    const adds = Array.from({ length: count }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...adds)]);
    expect(latchSensitiveReplacements([removal(parent, secret())]).includes(adds[0])).toBe(kept);
  });

  it('an id set after the insertion is caught by an attribute-only call, with a crowd remembered (WebView)', () => {
    const next = input({ type: 'text' });
    const crowd = Array.from({ length: 250 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    latchSensitiveReplacements([addition(div(), next, ...crowd)]);
    next.attrs.id = 'pw';
    advance(1); // the very next call, whatever it carries: no pause, no timer
    const out = latchSensitiveReplacements([{ type: 'attributes', target: next }]);
    expect(out).toContain(next);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a secret leaving the same parent twice is one loss entry', () => {
    const parent = div();
    latchSensitiveReplacements([removal(parent, secret()), removal(parent, secret())]);
    expect(rememberedReplacementCount()).toBe(3); // the parent once, and the two fields themselves (for the value comparison)
  });

  it('empties are not counted against the input-bearing bound', () => {
    const parent = div();
    const empty = empties(64);
    const adds = Array.from({ length: 256 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...empty, ...adds)]);
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(256);
    expect(out).toContain(adds[0]); // nothing evicted: 64 empties + 256 holders is within both bounds
  });

  it('an input appended to a remembered empty wrapper later is still matched, even after the empties were classified (no stale answer)', () => {
    const parent = div();
    const wrapper = div();
    wrapper.querySelector = (() => null) as never;
    latchSensitiveReplacements([addition(parent, wrapper)]); // classified: holds nothing
    const next = input({ type: 'text' });
    wrapper.querySelector = (() => next) as never;
    wrapper.querySelectorAll = (() => [next]) as never;
    latchSensitiveReplacements([addition(wrapper, next)]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]); // pressure on the empties: the wrapper is asked again
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an input matched in an earlier call is returned by later ones without being read again', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    const reads = vi.spyOn(next, 'getAttribute');
    expect(latchSensitiveReplacements([])).toEqual([next]);
    expect(reads).not.toHaveBeenCalled();
  });

  it('an add that is neither where a secret left nor matchable by key is not read at all (per-call cost)', () => {
    const other = Array.from({ length: 50 }, () => input({ type: 'tel', id: 'f' }));
    const attrs = other.map((o) => vi.spyOn(o, 'getAttribute'));
    const queries = other.map((o) => vi.spyOn(o, 'querySelectorAll'));
    latchSensitiveReplacements([addition(div(), ...other)]);
    latchSensitiveReplacements([removal(div(), secret())]); // a keyless loss elsewhere
    for (let i = 0; i < 20; i += 1) latchSensitiveReplacements([]);
    expect(attrs.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(0);
    expect(queries.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(0);
  });

  it('while a KEY is lost every call reads the adds again (an id set after the insertion is caught at once)', () => {
    const other = Array.from({ length: 5 }, () => input({ type: 'tel', id: 'f' }));
    const attrs = other.map((o) => vi.spyOn(o, 'getAttribute'));
    latchSensitiveReplacements([addition(div(), ...other)]);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'zz' }))]);
    const first = attrs.reduce((n, spy) => n + spy.mock.calls.length, 0);
    latchSensitiveReplacements([]);
    expect(attrs.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBeGreaterThan(first);
  });

  it('a key lost after the add still matches it', () => {
    const next = input({ type: 'text', id: 'later' });
    latchSensitiveReplacements([addition(div(), next)]);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'other' }))]); // another key
    expect(isLatchedSensitiveInput(next)).toBe(false);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'later' }))]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an input added to a wrapper remembered in the lost parent is matched through the chain', () => {
    const parent = div();
    const wrapper = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, wrapper)]);
    latchSensitiveReplacements([addition(wrapper, next)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('empties expire with the window', () => {
    latchSensitiveReplacements([addition(div(), ...empties(3))]);
    expect(rememberedReplacementCount()).toBe(3);
    advance(1001);
    latchSensitiveReplacements([]);
    expect(rememberedReplacementCount()).toBe(0);
  });

  it('an add moved to the lost parent is matched under its new parent', () => {
    const lost = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(div(), next)]);
    latchSensitiveReplacements([addition(lost, next)]); // moved
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  // A real DOM knows its parents; the fakes learn them here.
  const under = <T extends Fake>(child: T, parent: Fake): T => {
    (child as unknown as { parentNode: unknown }).parentNode = parent;
    return child;
  };

  describe('an empty wrapper evicted by a burst of empties still anchors a later fill (#803 item 11)', () => {
    /** The secret leaves `parent` and a skeleton is added where it left, then a burst of empties elsewhere evicts the skeleton. */
    const evictedSkeleton = () => {
      const parent = div();
      const skeleton = under(div(), parent);
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, skeleton)]);
      latchSensitiveReplacements([addition(div(), ...empties(70))]); // the burst: more than 64 empties
      return { parent, skeleton };
    };
    const fill = (skeleton: Fake) => {
      const next = input({ type: 'text' });
      skeleton.inner.push(next);
      skeleton.children.push(next);
      latchSensitiveReplacements([addition(skeleton, next)]);
      return next;
    };

    it('the real input appended into the evicted skeleton is latched', () => {
      const { skeleton } = evictedSkeleton();
      advance(300);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true);
    });

    it('the same fill into a wrapper that never sat where a secret left is not latched', () => {
      evictedSkeleton();
      const elsewhere = div();
      const stranger = under(div(), elsewhere);
      latchSensitiveReplacements([addition(elsewhere, stranger)]);
      latchSensitiveReplacements([addition(div(), ...empties(70))]);
      expect(isLatchedSensitiveInput(fill(stranger))).toBe(false);
    });

    it('the anchor lasts the window and no longer', () => {
      const { skeleton } = evictedSkeleton();
      advance(1100);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(false);
    });

    it('an evicted wrapper that was never matched by place anchors nothing', () => {
      const parent = div();
      const elsewhere = div();
      const stray = under(div(), elsewhere); // added elsewhere
      latchSensitiveReplacements([addition(elsewhere, stray)]);
      latchSensitiveReplacements([addition(div(), ...empties(70))]);
      latchSensitiveReplacements([removal(parent, secret())]);
      expect(isLatchedSensitiveInput(fill(stray))).toBe(false);
    });

    it('the anchor is the wrapper itself: a pre-existing sibling under the lost parent is not latched by the burst (no over-masking)', () => {
      const parent = div();
      const sibling = under(div(), parent); // there before the secret left
      const { skeleton } = (() => {
        const sk = under(div(), parent);
        latchSensitiveReplacements([removal(parent, secret()), addition(parent, sk)]);
        latchSensitiveReplacements([addition(div(), ...empties(70))]);
        return { skeleton: sk };
      })();
      advance(300);
      expect(isLatchedSensitiveInput(fill(sibling))).toBe(false);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true);
    });

    it('add first (an animated swap): a wrapper evicted BEFORE the secret leaves still anchors its fill, burst in a later batch', () => {
      const parent = div();
      const skeleton = under(div(), parent);
      latchSensitiveReplacements([addition(parent, skeleton)]);
      latchSensitiveReplacements([addition(div(), ...empties(70))]); // evicts it, no loss yet
      latchSensitiveReplacements([removal(parent, secret())]);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true);
    });

    it('add first, wrapper and burst in ONE batch, the loss in the next', () => {
      const parent = div();
      const skeleton = under(div(), parent);
      latchSensitiveReplacements([addition(parent, skeleton), addition(div(), ...empties(70))]);
      latchSensitiveReplacements([removal(parent, secret())]);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true);
    });

    it('the holder cap keeps the anchor too: a wrapper holding a checkbox, pushed out by 300 input-bearing adds, still anchors its fill', () => {
      const parent = div();
      const box = under(div(input({ type: 'checkbox' })), parent);
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, box)]);
      latchSensitiveReplacements([
        addition(div(), ...Array.from({ length: 300 }, () => div(input({ type: 'text' })))),
      ]);
      expect(isLatchedSensitiveInput(fill(box))).toBe(true);
    });

    it('past 1024 evicted adds nothing is forgotten silently: the oldest leave a trace under their lost parent (over-matching, fail closed)', () => {
      const parent = div();
      const skeleton = under(div(), parent);
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, skeleton)]);
      for (let i = 0; i < 17; i += 1) {
        latchSensitiveReplacements([addition(div(), ...empties(70))]); // 17 x ~70 evictions: well past 1024
      }
      const sibling = under(div(), parent);
      // 64 adds kept + 1024 evicted kept (the bound) + 5 small entries (the lost parent, the secret, its keys, the one trace)
      expect(rememberedReplacementCount()).toBe(64 + 1024 + 5);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true); // the wrapper itself was pushed out of the books
      expect(isLatchedSensitiveInput(fill(sibling))).toBe(true); // and so is anything under the parent: over-matching, by design
    });

    /** Push the books past MAX_EVICTED_ADDS: 17 bursts of 70 empties under an unrelated parent. */
    const overflow = () => {
      for (let i = 0; i < 17; i += 1) {
        latchSensitiveReplacements([addition(div(), ...empties(70))]);
      }
    };

    it('the trace keeps the NEWEST time: an older add pushed out later does not cut it short', () => {
      const parent = div();
      const holder = under(div(input({ type: 'checkbox' })), parent); // older, input-bearing: evicted after the empties
      latchSensitiveReplacements([addition(parent, holder)]);
      advance(500);
      const skeleton = under(div(), parent); // newer, empty: evicted first
      latchSensitiveReplacements([addition(parent, skeleton)]);
      latchSensitiveReplacements([
        addition(
          div(),
          ...empties(70),
          ...Array.from({ length: 300 }, () => div(input({ type: 'text' }))),
        ),
      ]);
      overflow();
      advance(800); // t = 1300: the holder's window is over, the skeleton's is not
      latchSensitiveReplacements([removal(parent, secret())]);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true);
    });

    it('the trace map is bounded (1024): the oldest trace is let go', () => {
      for (let i = 0; i < 40; i += 1) {
        // 100 adds, each under its OWN parent: all pushed through the books, each overflow leaves one trace
        const parents = Array.from({ length: 100 }, () => div());
        latchSensitiveReplacements(parents.map((p) => addition(p, div())));
      }
      expect(rememberedReplacementCount()).toBe(64 + 1024 + 1024);
    });

    it('traces and evicted adds, out of order or not, are all let go by the timer sweep', () => {
      vi.useFakeTimers();
      try {
        const parent = div();
        latchSensitiveReplacements([
          addition(parent, under(div(input({ type: 'checkbox' })), parent)),
        ]);
        advance(500);
        latchSensitiveReplacements([
          addition(
            div(),
            ...empties(70),
            ...Array.from({ length: 300 }, () => div(input({ type: 'text' }))),
          ),
        ]);
        overflow();
        expect(rememberedReplacementCount()).toBeGreaterThan(1024);
        advance(1500);
        vi.advanceTimersByTime(1500);
        expect(rememberedReplacementCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the sweep reschedules for the evicted adds and traces that are still within the window, then lets them go', () => {
      vi.useFakeTimers();
      try {
        latchSensitiveReplacements([addition(div(), div())]); // t = 0: the first sweep is due at 1050
        advance(600);
        vi.advanceTimersByTime(600);
        overflow(); // t = 600: evicted adds and traces, newer than the first sweep
        advance(450);
        vi.advanceTimersByTime(450); // t = 1050: the sweep runs, finds them live, and sets the next one
        expect(rememberedReplacementCount()).toBeGreaterThan(1024);
        advance(700);
        vi.advanceTimersByTime(700); // t = 1750: past their window
        expect(rememberedReplacementCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the evicted books expire in steps, each when due (the oldest is tracked, and tracked again after a step)', () => {
      overflow(); // t = 0
      advance(400);
      overflow(); // t = 400
      advance(400);
      overflow(); // t = 800
      const full = rememberedReplacementCount();
      advance(300); // t = 1100: what came at t = 0 is due, the rest is not
      latchSensitiveReplacements([]);
      const afterFirst = rememberedReplacementCount();
      expect(afterFirst).toBeLessThan(full);
      advance(100); // t = 1200: nothing is due (t = 400 is due at 1400): the books are as they were
      latchSensitiveReplacements([]);
      expect(rememberedReplacementCount()).toBe(afterFirst);
      advance(250); // t = 1450: what came at t = 400 is due
      latchSensitiveReplacements([]);
      const afterSecond = rememberedReplacementCount();
      expect(afterSecond).toBeLessThan(afterFirst);
      advance(400); // t = 1850: the last is due
      latchSensitiveReplacements([]);
      expect(rememberedReplacementCount()).toBe(0);
    });

    it('an unreadable wrapper matched by its place, pushed out of every book, still leaves its trace under the lost parent', () => {
      const parent = div();
      const wrapper = under(div(), parent);
      wrapper.querySelectorAll = () => {
        throw new Error('unreadable');
      };
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
      for (let i = 0; i < 6; i += 1) {
        // 6 x 250 input-bearing adds: past the holder cap, then past the evicted bound
        latchSensitiveReplacements([
          addition(div(), ...Array.from({ length: 250 }, () => div(input({ type: 'text' })))),
        ]);
      }
      const fresh = under(div(), parent);
      expect(isLatchedSensitiveInput(fill(fresh))).toBe(true);
    });

    it('a trace names the LOST parent of a nested add: a new wrapper under it is still anchored after the overflow', () => {
      const parent = div();
      const outer = under(div(input({ type: 'checkbox' })), parent); // a holder: stays in the books
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, outer)]);
      const inner = under(div(), outer); // empty, matched through `outer`; evicted, and then pushed out of the evicted books
      latchSensitiveReplacements([addition(outer, inner)]);
      overflow();
      const fresh = under(div(), parent);
      expect(isLatchedSensitiveInput(fill(fresh))).toBe(true);
    });

    it('a trace under a parent that is NOT lost matches nothing', () => {
      const quiet = div();
      for (let i = 0; i < 17; i += 1) {
        latchSensitiveReplacements([addition(quiet, ...empties(70))]); // overflow, each under `quiet`
      }
      latchSensitiveReplacements([removal(div(), secret())]); // a loss elsewhere
      const child = under(div(), quiet);
      expect(isLatchedSensitiveInput(fill(child))).toBe(false);
    });

    it('an add that was NOT matched by place leaves its trace under its own parent: the loss that comes later still finds the fill', () => {
      const parent = div();
      const skeleton = under(div(), parent);
      latchSensitiveReplacements([addition(parent, skeleton)]); // no loss yet
      for (let i = 0; i < 17; i += 1) {
        latchSensitiveReplacements([addition(div(), ...empties(70))]);
      }
      latchSensitiveReplacements([removal(parent, secret())]);
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(true);
    });

    it('an add pushed out of the overflow with no parent to name leaves no trace (and does not throw)', () => {
      for (let i = 0; i < 17; i += 1) {
        latchSensitiveReplacements([addition(undefined, ...empties(70))]);
      }
      expect(rememberedReplacementCount()).toBe(64 + 1024); // no trace for a parent that is nothing
      latchSensitiveReplacements([removal(undefined, secret())]);
      expect(() => latchSensitiveReplacements([])).not.toThrow();
    });

    it('a quiet page lets go of evicted adds by the timer sweep too', () => {
      vi.useFakeTimers();
      try {
        evictedSkeleton();
        expect(rememberedReplacementCount()).toBeGreaterThan(0);
        advance(1200);
        vi.advanceTimersByTime(1200);
        expect(rememberedReplacementCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the anchor is not outlived by its loss: a skeleton added late in the window anchors nothing once the loss expired', () => {
      const parent = div();
      latchSensitiveReplacements([removal(parent, secret())]);
      advance(600);
      const skeleton = under(div(), parent);
      latchSensitiveReplacements([addition(parent, skeleton)]);
      latchSensitiveReplacements([addition(div(), ...empties(70))]); // evicts it
      advance(500); // the loss (t0) is over, the skeleton's own window is not
      latchSensitiveReplacements([removal(div(), secret())]); // another, live loss: the expired one is gone, this one is not its parent
      expect(isLatchedSensitiveInput(fill(skeleton))).toBe(false);
    });

    it('a quiet page lets go of the anchor with the rest', () => {
      evictedSkeleton();
      expect(rememberedReplacementCount()).toBeGreaterThan(0);
      advance(1200);
      latchSensitiveReplacements([]);
      expect(rememberedReplacementCount()).toBe(0);
    });

    it('an anchored fill is found through a deeper wrapper too (the live parent chain)', () => {
      const { skeleton } = evictedSkeleton();
      const inner = under(div(), skeleton);
      skeleton.inner.push(inner);
      skeleton.children.push(inner);
      expect(isLatchedSensitiveInput(fill(inner))).toBe(true);
    });
  });

  it('R1: an input appended later, deep inside a wrapper added where the secret left, is matched', () => {
    const parent = div();
    const inner = div();
    const wrapper = under(div(inner), parent);
    under(inner, wrapper);
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
    const next = under(input({ type: 'text' }), inner);
    inner.inner.push(next);
    latchSensitiveReplacements([addition(inner, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R2: the same with the removal, the wrapper and the fill in three separate batches', () => {
    const parent = div();
    const inner = div();
    const wrapper = under(div(inner), parent);
    under(inner, wrapper);
    latchSensitiveReplacements([addition(parent, wrapper)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    const next = under(input({ type: 'text' }), inner);
    inner.inner.push(next);
    latchSensitiveReplacements([addition(inner, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R3: a wrapper nested seven deep under the lost parent is followed, however deep', () => {
    const lost = div();
    const chain = Array.from({ length: 7 }, () => div());
    for (const [i, c] of chain.entries()) under(c, i === 0 ? lost : (chain[i - 1] as Fake));
    const next = under(input({ type: 'text' }), chain[6] as Fake);
    chain[6]?.inner.push(next);
    latchSensitiveReplacements([addition(lost, chain[0] as Fake)]); // the wrapper is the remembered add; the rest is live DOM
    latchSensitiveReplacements([addition(chain[6] as Fake, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R3c: twenty levels deep under a remembered wrapper (the walk is not short)', () => {
    const lost = div();
    const chain = Array.from({ length: 20 }, () => div());
    for (const [i, c] of chain.entries()) under(c, i === 0 ? lost : (chain[i - 1] as Fake));
    latchSensitiveReplacements([addition(lost, chain[0] as Fake)]);
    const next = under(input({ type: 'text' }), chain[19] as Fake);
    latchSensitiveReplacements([addition(chain[19] as Fake, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a body-level modal removed does not make every later input in the document a replacement', () => {
    const body = div();
    const modalPassword = input({ type: 'password', id: 'p' });
    latchSensitiveReplacements([removal(body, modalPassword)]); // the portal leaves `body` itself
    const page = under(div(), body);
    const later = under(input({ type: 'text' }), page);
    page.inner.push(later);
    latchSensitiveReplacements([addition(page, later)]); // elsewhere in the document
    expect(isLatchedSensitiveInput(later)).toBe(false);
    const direct = input({ type: 'text' });
    latchSensitiveReplacements([addition(body, direct)]); // but what is added to `body` itself IS where it left
    expect(isLatchedSensitiveInput(direct)).toBe(true);
  });

  it('an input in a node that is not an add, below a lost parent, is not a replacement (main breadth)', () => {
    const lost = div();
    const plain = under(div(), lost);
    const next = under(input({ type: 'text' }), plain);
    latchSensitiveReplacements([addition(plain, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('the empty count follows an empty that got an input (re-check before evicting)', () => {
    const parent = div();
    const first = div();
    latchSensitiveReplacements([addition(parent, first)]); // classified empty
    first.inner.push(input({ type: 'text' }));
    const second = div();
    second.querySelector = (() => null) as never;
    const scanned = vi.spyOn(second, 'querySelectorAll');
    const others = Array.from({ length: 63 }, () => {
      const e = div();
      e.querySelector = (() => null) as never;
      return e;
    });
    latchSensitiveReplacements([addition(parent, second, ...others)]); // 65 empties: `first` is asked again, becomes a holder
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(scanned).toHaveBeenCalled(); // the 64 empties stayed
  });

  it('an old empty that got an input is reclassified BEFORE any holder is evicted: the newest add survives', () => {
    const parent = div();
    const holders = Array.from({ length: 255 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...holders)]);
    const oldEmpties = empties(64);
    for (const e of oldEmpties) e.querySelector = (() => null) as never;
    latchSensitiveReplacements([addition(parent, ...oldEmpties)]); // 64 empties, classified
    oldEmpties[0]!.querySelector = (() => ({})) as never;
    oldEmpties[0]!.inner.push(input({ type: 'text' })); // the oldest now holds an input
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next, div())]); // 65 empties: the oldest is asked again
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
    expect(isLatchedSensitiveInput(holders[0] as never)).toBe(false); // 257 holders: the OLDEST goes, not the newest
    expect(isLatchedSensitiveInput(holders[1] as never)).toBe(true);
  });

  it('a shadow root is climbed through its host; an element with a string `host` (an <a>) is not', () => {
    const lost = div();
    const root = div();
    const host = div();
    (host as unknown as { host: unknown; nodeType: number }).nodeType = 1;
    (root as unknown as { host: unknown; nodeType: number }).host = host;
    (root as unknown as { nodeType: number }).nodeType = 11;
    latchSensitiveReplacements([addition(lost, host)]);
    const viaShadow = input({ type: 'text' });
    latchSensitiveReplacements([addition(root, viaShadow)]); // root -> host (remembered add under lost)
    const link = div();
    (link as unknown as { host: unknown }).host = host; // an element that merely carries a `host` property
    (link as unknown as { nodeType: number }).nodeType = 1;
    const viaLink = input({ type: 'text' });
    latchSensitiveReplacements([addition(link, viaLink)]); // link is neither an add nor a shadow root: no climb
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(viaShadow)).toBe(true);
    expect(isLatchedSensitiveInput(viaLink)).toBe(false);
  });

  it('a holder at exactly the bound is kept while empties are over theirs', () => {
    const parent = div();
    const holders = Array.from({ length: 256 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...holders)]);
    latchSensitiveReplacements([addition(parent, ...empties(70))]);
    expect(latchSensitiveReplacements([removal(parent, secret())])).toContain(holders[0]);
  });

  it('R3b: a chain known only from the remembered adds (a detached wrapper) is followed too', () => {
    const lost = div();
    const w1 = div();
    const w2 = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(lost, w1)]);
    latchSensitiveReplacements([addition(w1, w2)]);
    latchSensitiveReplacements([addition(w2, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R5: a wrapper already matched and then re-inserted with new inputs is matched again', () => {
    const parent = div();
    const wrapper = div();
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
    const next = input({ type: 'text' });
    wrapper.inner.push(next);
    latchSensitiveReplacements([addition(parent, wrapper)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R6: a wrapper empty when first seen, filled deeper, then its parent loses the secret', () => {
    const parent = div();
    const inner = div();
    const wrapper = under(div(inner), parent);
    under(inner, wrapper);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'other' }))]);
    latchSensitiveReplacements([addition(parent, wrapper)]);
    const next = under(input({ type: 'text' }), inner);
    inner.inner.push(next);
    latchSensitiveReplacements([addition(inner, next)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R4: an id set AFTER the insertion matches a key lost afterwards (read again, not cached)', () => {
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(div(), next)]);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'other' }))]);
    next.attrs.id = 'pw';
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('R4b: an id set after the insertion, while the key is already lost, is caught by the very next call (few adds)', () => {
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    latchSensitiveReplacements([addition(div(), next)]);
    next.attrs.id = 'pw';
    advance(10);
    latchSensitiveReplacements([]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a record with no target still matches an add with no target', () => {
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      { type: 'childList', target: undefined, removedNodes: [secret()], addedNodes: [next] },
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an input attached later inside the shadow root of a host added where the secret left is matched', () => {
    const parent = div();
    const root = div();
    const host = under(div(), parent);
    (root as unknown as { host: unknown; nodeType: number }).host = host;
    (root as unknown as { nodeType: number }).nodeType = 11;
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, host)]);
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(root, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the empty count follows the expiry: expired empties do not push out a new one', () => {
    latchSensitiveReplacements([addition(div(), ...empties(64))]);
    advance(1100);
    latchSensitiveReplacements([]);
    const parent = div();
    const fresh = div();
    fresh.querySelector = (() => null) as never;
    const scanned = vi.spyOn(fresh, 'querySelectorAll');
    latchSensitiveReplacements([addition(parent, fresh)]);
    latchSensitiveReplacements([addition(div(), div())]); // one more empty: 2 of 64, nobody is evicted
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(scanned).toHaveBeenCalled();
  });

  it('a host without setTimeout still works (nothing is scheduled)', () => {
    vi.stubGlobal('setTimeout', undefined);
    try {
      const parent = div();
      const next = input({ type: 'text' });
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, next)]);
      expect(isLatchedSensitiveInput(next)).toBe(true);
      advance(1100);
      expect(latchSensitiveReplacements([])).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the holder count follows the expiry: a crowd that expired does not make the next field look evicted', () => {
    const crowd = Array.from({ length: 256 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(div(), ...crowd)]);
    advance(1100);
    latchSensitiveReplacements([]);
    const parent = div();
    const next = input({ type: 'text' }); // not under `parent` in the DOM: only the remembered add can find it
    latchSensitiveReplacements([addition(parent, next)]);
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 100 }, () => input({ type: 'text' }))),
    ]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a node moved out of the lost parent without a record is still matched by where it was added', () => {
    const lost = div();
    const elsewhere = div();
    const next = under(input({ type: 'text' }), elsewhere);
    latchSensitiveReplacements([addition(lost, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a wrapper matched by its place is not read again by later passes', () => {
    const parent = div();
    const wrapper = div(input({ type: 'text' }));
    const reads = vi.spyOn(wrapper, 'querySelectorAll');
    latchSensitiveReplacements([
      removal(parent, input({ type: 'password', id: 'pw' })),
      addition(parent, wrapper),
    ]);
    const after = reads.mock.calls.length;
    for (let i = 0; i < 5; i += 1) {
      advance(60); // each call is due a rescan, and a new loss besides
      latchSensitiveReplacements([removal(div(), input({ type: 'password', id: `k${i}` }))]);
    }
    expect(reads.mock.calls.length).toBe(after);
  });

  it('the returned list is the same array until it changes', () => {
    const parent = div();
    const first = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, first)]);
    const list = latchSensitiveReplacements([]);
    expect(latchSensitiveReplacements([])).toBe(list);
    const second = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, second)]);
    expect(latchSensitiveReplacements([])).not.toBe(list);
    expect(latchSensitiveReplacements([])).toEqual([first, second]);
    advance(1001);
    expect(latchSensitiveReplacements([])).toEqual([]);
  });

  it('a parent whose parentNode cannot be read ends the walk (nothing above it is known)', () => {
    const lost = div();
    const hostile = div();
    Object.defineProperty(hostile, 'parentNode', {
      get() {
        throw new Error('hostile');
      },
    });
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(hostile, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
    latchSensitiveReplacements([removal(hostile, secret())]); // but a secret leaving the hostile parent itself matches
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the sweep reschedules itself while later entries are still inside the window, and a forgotten memory ends it', () => {
    vi.useFakeTimers();
    try {
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      advance(900);
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      vi.advanceTimersByTime(1050); // fires with the second add still live
      advance(150);
      expect(rememberedReplacementCount()).toBeGreaterThan(0);
      advance(1000);
      vi.advanceTimersByTime(1100);
      expect(rememberedReplacementCount()).toBe(0);
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      forgetRecentReplacements();
      vi.advanceTimersByTime(2000); // the stale timer finds another memory: does nothing
      expect(rememberedReplacementCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a taken input is not renewed in the returned set by a later match: it leaves at the window from its first take', () => {
    const first = div();
    const second = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(first, next)]);
    latchSensitiveReplacements([removal(first, secret())]); // taken at 0
    advance(900);
    latchSensitiveReplacements([addition(second, next), removal(second, secret())]); // moved, taken again
    advance(200);
    expect(latchSensitiveReplacements([])).toEqual([]);
  });

  it('the returned set keeps an input at exactly the window', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    advance(1000);
    expect(latchSensitiveReplacements([])).toEqual([next]);
    advance(1);
    expect(latchSensitiveReplacements([])).toEqual([]);
  });

  it('a node seen again is the newest: an older one behind it still expires on time', () => {
    const again = input({ type: 'text' });
    const old = input({ type: 'text' });
    latchSensitiveReplacements([addition(div(), again)]);
    advance(100);
    latchSensitiveReplacements([addition(div(), old)]);
    advance(800);
    latchSensitiveReplacements([addition(div(), again)]); // at 900
    advance(201); // old is 1101 old, again 201
    latchSensitiveReplacements([]);
    expect(rememberedReplacementCount()).toBe(1);
  });

  it('a matched input is not read again on later calls', () => {
    const parent = div();
    const next = input({ type: 'text' });
    let typeReads = 0;
    Object.defineProperty(next, 'type', {
      get() {
        typeReads += 1;
        return 'text';
      },
    });
    latchSensitiveReplacements([addition(parent, next)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    const after = typeReads;
    for (let i = 0; i < 10; i += 1) latchSensitiveReplacements([]);
    expect(typeReads).toBe(after);
  });

  it('the sweep timer never keeps a process alive (unref)', () => {
    const unref = vi.fn();
    vi.stubGlobal('setTimeout', () => ({ unref }));
    try {
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the sweep escapes the zone: it starts with the ORIGINAL timer zone.js keeps, not the patched one (#803 item 10)', () => {
    const patched = vi.fn(() => 1);
    const original = vi.fn(() => 2);
    vi.stubGlobal('setTimeout', patched);
    (globalThis as { __zone_symbol__setTimeout?: unknown }).__zone_symbol__setTimeout = original;
    try {
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      expect(original).toHaveBeenCalledTimes(1);
      expect(patched).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as { __zone_symbol__setTimeout?: unknown }).__zone_symbol__setTimeout;
      vi.unstubAllGlobals();
    }
  });

  it('the sweep releases everything within the window (+50 ms) of the LAST activity, not a whole window later', () => {
    vi.useFakeTimers();
    try {
      const step = (ms: number): void => {
        for (let i = 0; i < ms; i += 1) {
          advance(1); // the hand clock and the timers move together, a millisecond at a time
          vi.advanceTimersByTime(1);
        }
      };
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      step(900);
      latchSensitiveReplacements([
        removal(div(), input({ type: 'password', id: 'k' })),
        addition(div(), input({ type: 'text' })),
      ]);
      step(1049); // 1949: the first sweep (1050) found the later entries alive and set the next one for the moment they expire
      expect(rememberedReplacementCount()).toBeGreaterThan(0);
      step(2); // 1951 = 900 + 1000 + 50 + 1
      expect(rememberedReplacementCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the sweep is timed by the OLDEST survivor among adds, parents and keys', () => {
    vi.useFakeTimers();
    try {
      const step = (ms: number): void => {
        for (let i = 0; i < ms; i += 1) {
          advance(1);
          vi.advanceTimersByTime(1);
        }
      };
      const shared = div();
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]); // 0
      step(500);
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]); // 500
      step(50);
      latchSensitiveReplacements([removal(div(), secret())]); // 550: a keyless loss, its parent older than every key
      step(50);
      latchSensitiveReplacements([removal(shared, input({ type: 'password', id: 'k1' }))]); // 600
      step(300);
      latchSensitiveReplacements([removal(shared, input({ type: 'password', id: 'k2' }))]); // 900
      step(660); // 1560: the add of 500 expired at the sweep at 1550; the parent of 550 and the key of 600 are alive
      expect(rememberedReplacementCount()).toBe(7); // the parents of 550 and 900, k1, k2, and the fields of 550, 600, 900
      step(45); // 1605: the parent and the field of 550 expired at the sweep at 1600
      expect(rememberedReplacementCount()).toBe(5);
      step(50); // 1655: the key and the field of 600 expired at the sweep at 1650
      expect(rememberedReplacementCount()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the sweep is timed by an input returned earlier than the losses that remain', () => {
    vi.useFakeTimers();
    try {
      const step = (ms: number): void => {
        for (let i = 0; i < ms; i += 1) {
          advance(1);
          vi.advanceTimersByTime(1);
        }
      };
      const parent = div();
      latchSensitiveReplacements([addition(parent, input({ type: 'text' }))]); // 0
      step(550);
      latchSensitiveReplacements([removal(parent, secret())]); // 550: taken
      step(250);
      latchSensitiveReplacements([removal(parent, secret())]); // 800: the parent renewed
      step(760); // 1560: the add expired at the sweep at 1050; the sweep for the input taken at 550 is at 1600
      expect(rememberedReplacementCount()).toBe(4); // the input, the parent, and the fields lost at 550 and 800
      step(45); // 1605: the input and the field of 550 expired
      expect(rememberedReplacementCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a quiet page lets go of the remembered nodes by itself (timer sweep)', () => {
    vi.useFakeTimers();
    try {
      const parent = div();
      const next = input({ type: 'text' });
      latchSensitiveReplacements([addition(parent, next)]);
      latchSensitiveReplacements([removal(parent, secret())]);
      expect(rememberedReplacementCount()).toBeGreaterThan(0);
      advance(1100);
      vi.advanceTimersByTime(1100); // the sweep fires: nothing calls the latch
      expect(rememberedReplacementCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a replay drain() that splits the swap mid-task still stamps the earlier field (round 3: the browser callback runs between)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const crowd = Array.from({ length: 70 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, next)]); // replay's drain(): only the insertion so far
    latchSensitiveReplacements([
      addition(parent, next),
      removal(parent, secret()),
      addition(parent, ...crowd),
    ]); // the browser watch: the whole batch
    const replay = latchSensitiveReplacements([
      removal(parent, secret()),
      addition(parent, ...crowd),
    ]); // replay: the rest
    expect(replay).toContain(next);
  });
});

describe('autocomplete modifier tokens name no field (#803 item 5)', () => {
  const swap = (oldAc: string, newAc: string): boolean => {
    const next = input({ type: 'text', autocomplete: newAc });
    latchSensitiveReplacements([
      removal(div(), input({ type: 'password', autocomplete: oldAc })),
      addition(div(), next),
    ]);
    return isLatchedSensitiveInput(next);
  };

  it.each([
    'webauthn',
    'shipping',
    'billing',
    'home',
    'work',
    'mobile',
    'fax',
    'pager',
  ])('a shared `%s` alone does not match', (modifier) =>
    expect(swap(`current-password ${modifier}`, `username ${modifier}`)).toBe(false));

  it('the shared field token still matches, modifiers or not', () => {
    expect(swap('current-password webauthn', 'current-password')).toBe(true);
    expect(swap('new-password', 'billing new-password')).toBe(true);
  });
});

describe('the window clock (#803 items 6 and e)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const perf = (): { now(): number } =>
    (globalThis as unknown as { performance: { now(): number } }).performance;

  const freshModule = async () => {
    vi.resetModules();
    const fresh = await import('./sensitive-replacement');
    const sensitive = await import('./sensitive-input');
    return { latch: fresh.latchSensitiveReplacements, latched: sensitive.isLatchedSensitiveInput };
  };

  it('reads performance.now, so a wall-clock step cannot move the window', async () => {
    let t = 5000;
    vi.spyOn(perf(), 'now').mockImplementation(() => t);
    const { latch, latched } = await freshModule(); // the clock is bound at load
    const wall = vi.spyOn(Date, 'now');
    const parent = div();
    const next = input({ type: 'text' });
    latch([removal(parent, secret())]);
    wall.mockReturnValue(1); // a correction back to 1970
    t += 500;
    latch([addition(parent, next)]);
    expect(latched(next)).toBe(true); // still inside the window
    t += 1001;
    const late = input({ type: 'text' });
    latch([addition(parent, late)]);
    expect(latched(late)).toBe(false); // and expired by the monotonic clock
  });

  it('a page that PATCHES performance.now mid-session cannot move the window (the bound method is captured at load)', async () => {
    const { latch, latched } = await freshModule();
    const parent = div();
    const next = input({ type: 'text' });
    latch([removal(parent, secret())]);
    const real = perf().now;
    vi.spyOn(perf(), 'now').mockImplementation(() => 1e12); // a common monkeypatch
    latch([addition(parent, next)]);
    expect(latched(next)).toBe(true); // not expired by the foreign origin
    expect(real).toBeTypeOf('function');
  });

  it('falls back to Date.now where the host has no performance object (read at module load)', async () => {
    vi.stubGlobal('performance', undefined);
    vi.resetModules();
    const fresh = await import('./sensitive-replacement');
    const { isLatchedSensitiveInput: freshLatched } = await import('./sensitive-input');
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const parent = div();
    const next = input({ type: 'text' });
    fresh.latchSensitiveReplacements([removal(parent, secret())]);
    wall.mockReturnValue(10_500);
    fresh.latchSensitiveReplacements([addition(parent, next)]);
    expect(freshLatched(next)).toBe(true);
    wall.mockReturnValue(12_000);
    const late = input({ type: 'text' });
    fresh.latchSensitiveReplacements([addition(parent, late)]);
    expect(freshLatched(late)).toBe(false);
  });

  it('a page that REPLACES window.performance mid-session cannot move the window (the object is captured at load)', async () => {
    let t = 5000;
    vi.spyOn(perf(), 'now').mockImplementation(() => t);
    const { latch, latched } = await freshModule();
    const parent = div();
    const next = input({ type: 'text' });
    latch([removal(parent, secret())]);
    vi.stubGlobal('performance', { now: () => 9_999_999 });
    t += 500;
    latch([addition(parent, next)]);
    expect(latched(next)).toBe(true); // not expired by the foreign origin
  });
});

// #803 item 3: what a swap hands over by POSITION alone is a guess (a login form's successor is as likely the app's own field as the
// revealed password), so that latch holds for LATCH_LEASE_MS, not for good. A field that is the SAME field (shares a key, or the
// value of the lost secret), or that turns out to be a secret, is latched for good.
describe('a latch handed over by position alone lapses (#803 item 3)', () => {
  // A swap of a lone field for a lone field is a toggle (latched for good); a FORM replaced (here a secret beside a username) is a
  // transition, held by lease only.
  const swap = (next: Fake, lost: Fake = secret()) => {
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, div(lost, input({ type: 'text', name: 'user' }))),
      addition(parent, next),
    ]);
    return parent;
  };

  it('holds inside the window and is released after it', () => {
    const next = input({ type: 'text' });
    swap(next);
    advance(2000);
    expect(isLatchedSensitiveInput(next)).toBe(true); // the window is inclusive
    advance(1);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it("the window is the field's own: a later swap does not stretch an earlier field", () => {
    const first = input({ type: 'text' });
    swap(first);
    advance(1500);
    swap(input({ type: 'text' }));
    advance(600);
    expect(isLatchedSensitiveInput(first)).toBe(false);
  });

  it('a field sharing the id of the lost secret is latched for good', () => {
    const next = input({ type: 'text', id: 'pw' });
    swap(next, input({ type: 'password', id: 'pw' }));
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a field sharing an autocomplete token or a name is latched for good', () => {
    const a = input({ type: 'text', autocomplete: 'current-password' });
    swap(a, input({ type: 'password', autocomplete: 'current-password' }));
    const b = input({ type: 'text', name: 'pass' });
    swap(b, input({ type: 'password', name: 'pass' }));
    advance(60_000);
    expect(isLatchedSensitiveInput(a)).toBe(true);
    expect(isLatchedSensitiveInput(b)).toBe(true);
  });

  it("a field carrying the lost secret's (non-empty) value is latched for good, though nothing else matches", () => {
    const lost = Object.assign(secret(), { value: 'hunter2' });
    const next = Object.assign(input({ type: 'text' }), { value: 'hunter2' });
    swap(next, lost);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an empty value, or a different one, is not the secret: the lease applies', () => {
    const lost = Object.assign(secret(), { value: 'hunter2' });
    const empty = Object.assign(input({ type: 'text' }), { value: '' });
    const other = Object.assign(input({ type: 'text' }), { value: 'alice' });
    swap(empty, lost);
    swap(other, Object.assign(secret(), { value: 'hunter2' }));
    advance(2001);
    expect(isLatchedSensitiveInput(empty)).toBe(false);
    expect(isLatchedSensitiveInput(other)).toBe(false);
  });

  it('two EMPTY values are no match: nothing is revealed by an empty field', () => {
    const lost = Object.assign(secret(), { value: '' });
    const next = Object.assign(input({ type: 'text' }), { value: '' });
    swap(next, lost);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('an unreadable value keeps the latch for good (fail closed)', () => {
    const lost = Object.assign(secret(), { value: 'hunter2' });
    const next = input({ type: 'text' });
    Object.defineProperty(next, 'value', {
      get() {
        throw new Error('hostile');
      },
    });
    swap(next, lost);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a field that turns into a secret type after the swap is latched for good', () => {
    const next = input({ type: 'text' });
    swap(next);
    next.type = 'password';
    next.attrs.type = 'password';
    expect(isSensitiveInput(next)).toBe(true); // asking latches it for good
    next.type = 'text';
    next.attrs.type = 'text';
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('after the window a field is held only while its keys are those the loss named (taken when the swap happened)', () => {
    const next = input({ type: 'text' });
    const other = input({ type: 'text' });
    swap(next, input({ type: 'password', id: 'pw' }));
    swap(other, input({ type: 'password', id: 'pw' }));
    advance(2100); // the window is over, and so is the loss itself
    next.attrs.id = 'pw'; // set late: the same field as the lost one
    other.attrs.id = 'unrelated';
    expect(isLatchedSensitiveInput(next)).toBe(true);
    expect(isLatchedSensitiveInput(other)).toBe(false);
  });

  it('a field under a lease that a LATER swap takes again is looked at again: renewed, or made permanent when that swap is a toggle', () => {
    const next = input({ type: 'text' });
    const first = swap(next);
    advance(1500);
    latchSensitiveReplacements([
      removal(first, div(secret(), input({ type: 'text', name: 'user' }))),
      addition(first, next),
    ]);
    advance(1500); // 3 s after the first take, 1.5 s after the renewal
    expect(isLatchedSensitiveInput(next)).toBe(true);
    advance(600);
    expect(isLatchedSensitiveInput(next)).toBe(false);
    const toggled = input({ type: 'text' });
    const parent = swap(toggled);
    advance(1500);
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, toggled)]); // now a lone swap
    advance(60_000);
    expect(isLatchedSensitiveInput(toggled)).toBe(true);
  });

  it('a field that was already a secret (live type) is never leased', () => {
    const next = input({ type: 'password' });
    swap(next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a throwing key read keeps the latch for good', () => {
    const next = input({ type: 'text' });
    next.getAttribute = () => {
      throw new Error('hostile');
    };
    swap(next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the lost fields kept for the value comparison are bounded (oldest out)', () => {
    const parent = div();
    for (let i = 0; i < 80; i += 1) {
      latchSensitiveReplacements([removal(parent, Object.assign(secret(), { value: `v${i}` }))]);
    }
    expect(rememberedReplacementCount()).toBe(1 + 64); // the parent, 64 fields
    const oldest = Object.assign(input({ type: 'text' }), { value: 'v0' }); // v0 fell out: no longer compared
    const newest = Object.assign(input({ type: 'text' }), { value: 'v79' });
    latchSensitiveReplacements([
      addition(parent, div(oldest, input({ type: 'text' }))),
      addition(parent, div(newest, input({ type: 'text' }))),
    ]);
    advance(2001);
    expect(isLatchedSensitiveInput(oldest)).toBe(false);
    expect(isLatchedSensitiveInput(newest)).toBe(true);
  });
});

// #803 item 3, the SHAPE of the swap: a toggle replaces a lone field with a lone field (value, keys or nothing in common, however
// the framework fills it in later), and that field is the revealed secret for as long as it stays: latched for good. A form or a page
// replaced is a transition: held by lease only.
describe('a toggle-shaped swap is latched for good, whatever the field carries (#803 item 3)', () => {
  const lone = (secretField: Fake, ...added: Fake[]) => {
    const parent = div();
    latchSensitiveReplacements([removal(parent, secretField), addition(parent, ...added)]);
    return parent;
  };

  it('a lone field for a lone field: no value yet, no key, nothing in common', () => {
    const next = input({ type: 'text' });
    lone(secret(), next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a small wrapper of the field on either side counts as the field', () => {
    const wrapped = div(input({ type: 'text' }));
    const next = wrapped.inner[0] as Fake;
    lone(secret(), wrapped);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
    const next2 = input({ type: 'text' });
    lone(div(secret()) as unknown as Fake, next2);
    advance(60_000);
    expect(isLatchedSensitiveInput(next2)).toBe(true);
  });

  it('a field wrapper with its eye button and icon (input + button + svg + path) is still the field, on either side', () => {
    const eye = () => make('button', {}, [make('svg', {}, [make('path')])]);
    const next = input({ type: 'text' });
    lone(make('div', {}, [secret(), eye()]) as unknown as Fake, make('div', {}, [next, eye()]));
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a field and its label in a row (several elements, one control) is the field too', () => {
    const next = input({ type: 'text' });
    lone(
      make('div', {}, [
        make('label'),
        make('span', {}, [secret()]),
        make('small'),
      ]) as unknown as Fake,
      make('div', {}, [make('label'), make('span', {}, [next])]),
    );
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it("the size of a field row is bounded: 32 elements is a row, 33 is a page (by lease only); an icon's parts are not counted", () => {
    const fill = (n: number, ...core: Fake[]) =>
      make('div', {}, [...core, ...Array.from({ length: n - core.length }, () => make('i'))]);
    const a = input({ type: 'text' });
    lone(fill(32, secret()) as unknown as Fake, fill(32, a));
    advance(60_000);
    expect(isLatchedSensitiveInput(a)).toBe(true);
    const b = input({ type: 'text' });
    lone(fill(33, secret()) as unknown as Fake, fill(32, b));
    advance(2001);
    expect(isLatchedSensitiveInput(b)).toBe(false); // the removed side was a page
    const c = input({ type: 'text' });
    lone(fill(32, secret()) as unknown as Fake, fill(33, c));
    advance(2001);
    expect(isLatchedSensitiveInput(c)).toBe(false); // the arriving side is
    const d = input({ type: 'text' });
    const icon = () =>
      make(
        'svg',
        {},
        Array.from({ length: 200 }, () => make('path')),
      );
    lone(make('div', {}, [secret(), icon()]) as unknown as Fake, make('div', {}, [d, icon()]));
    advance(60_000);
    expect(isLatchedSensitiveInput(d)).toBe(true); // 200 parts inside an svg are one element
  });

  it('the size walk is BOUNDED: a removed page root of 10,000 children costs the cap, not the page', () => {
    let reads = 0;
    const kids = new Proxy(
      Array.from({ length: 10_000 }, () => make('div')),
      {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const page = make('div', {}, [secret()]);
    Object.defineProperty(page, 'children', { value: kids });
    const next = input({ type: 'text' });
    lone(page as unknown as Fake, next);
    expect(reads).toBeLessThanOrEqual(40);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a "show" checkbox, a hidden field, a radio or a button beside the field are not a second field', () => {
    const extras = () => [
      make('label', {}, [input({ type: 'checkbox' })]),
      input({ type: 'hidden', name: 'csrf' }),
      input({ type: 'radio' }),
      make('button', { type: 'button' }),
      make('button'), // an eye button with no type (a default submit, but not an EXPLICIT one)
    ];
    const next = input({ type: 'text' });
    lone(
      make('div', {}, [secret(), ...extras()]) as unknown as Fake,
      make('div', {}, [next, ...extras()]),
    );
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an icon of many parts does not make a field a form: the controls decide', () => {
    const icon = make(
      'svg',
      {},
      Array.from({ length: 20 }, () => make('path')),
    );
    const next = input({ type: 'text' });
    lone(
      make('div', {}, [secret(), icon]) as unknown as Fake,
      make('div', {}, [
        next,
        make(
          'svg',
          {},
          Array.from({ length: 20 }, () => make('g')),
        ),
      ]),
    );
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('asks the DOM for text-entry controls only (the real selector is exercised in Chromium, latch-lifetime e2e)', () => {
    const asked: string[] = [];
    const wrapper = make('div', {}, [secret()]);
    const base = wrapper.querySelectorAll;
    wrapper.querySelectorAll = ((selector: string) => {
      asked.push(selector);
      return base(selector);
    }) as never;
    lone(wrapper as unknown as Fake, input({ type: 'text' }));
    const controls = asked.find((q) => q.startsWith('input:not('));
    for (const type of [
      'hidden',
      'checkbox',
      'radio',
      'button',
      'submit',
      'reset',
      'image',
      'file',
      'range',
      'color',
    ]) {
      expect(controls).toContain(`:not([type=${type} i])`);
    }
    expect(controls).toContain(',select:not([hidden])');
    expect(controls?.includes(',textarea:not([hidden])')).toBe(true);
    for (const unseen of [
      ':not([hidden])',
      ':not([aria-hidden=true i])',
      ':not([style*="display:none" i])',
      ':not([style*="display: none" i])',
    ]) {
      expect(controls).toContain(unseen);
    }
  });

  it('a second TEXT control (a select, a textarea, another input) is a form', () => {
    for (const other of [make('select'), make('textarea'), input({ type: 'email' })]) {
      const next = input({ type: 'text' });
      lone(make('div', {}, [secret(), other]) as unknown as Fake, next);
      advance(2001);
      expect(isLatchedSensitiveInput(next)).toBe(false);
      forgetRecentReplacements();
    }
  });

  it('a select (or textarea) beside the secret is a form, not a toggle', () => {
    const next = input({ type: 'text' });
    lone(make('div', {}, [secret(), make('select')]) as unknown as Fake, next);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('only a removed SECRET is sized (a non-secret field leaving costs no walk of its subtree)', () => {
    const plain = make('div', {}, [input({ type: 'text' })]);
    const walked = vi.spyOn(plain, 'querySelector');
    latchSensitiveReplacements([removal(div(), plain)]);
    expect(walked.mock.calls.some((c) => String(c[0]).startsWith('form,'))).toBe(false);
  });

  it('a secret removed beside other fields (a form) is not a toggle', () => {
    const next = input({ type: 'text' });
    lone(div(secret(), input({ type: 'text', name: 'user' })) as unknown as Fake, next);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('several inputs arriving for the one that left is not a toggle', () => {
    const a = input({ type: 'text' });
    const b = input({ type: 'text' });
    lone(secret(), div(a, b));
    advance(2001);
    expect(isLatchedSensitiveInput(a)).toBe(false);
    expect(isLatchedSensitiveInput(b)).toBe(false);
  });

  it('a removal that cannot be sized counts as a field row (fail closed)', () => {
    const wrapper = div(secret());
    Object.defineProperty(wrapper, 'children', {
      get() {
        throw new Error('hostile');
      },
    });
    const next = input({ type: 'text' });
    lone(wrapper as unknown as Fake, next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a host whose DOM refuses the controls selector (too old for it) counts no controls: a field row, fail closed', () => {
    const wrapper = div(secret(), input({ type: 'text', name: 'u' })); // two controls: a form, were they counted
    const base = wrapper.querySelectorAll;
    wrapper.querySelectorAll = ((selector: string) => {
      if (selector.startsWith('input:not(')) throw new SyntaxError('unsupported selector');
      return base(selector);
    }) as never;
    const next = input({ type: 'text' });
    lone(wrapper as unknown as Fake, next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a child that has no children of its own (a text node, a plain object) is just one element', () => {
    const wrapper = div(secret());
    const bare = make('span');
    delete (bare as { children?: unknown }).children; // a node that offers no `children`
    wrapper.children.push(bare);
    const next = input({ type: 'text' });
    lone(wrapper as unknown as Fake, next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a node added where a secret left that cannot be read is latched for good', () => {
    const parent = div();
    const odd = div();
    odd.querySelectorAll = (() => {
      throw new Error('hostile');
    }) as never;
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, odd)]);
    advance(60_000);
    expect(isLatchedSensitiveInput(odd)).toBe(true);
  });

  it('a removal that cannot be read at all counts as lone, too', () => {
    const wrapper = div();
    wrapper.querySelectorAll = (() => {
      throw new Error('hostile');
    }) as never;
    const next = input({ type: 'text' });
    lone(wrapper as unknown as Fake, next);
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it("loneness is decided by the call's own removals: an earlier call that took a form from the parent does not downgrade a later toggle there (not an AND across calls)", () => {
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'user' }))),
    ]); // a form left
    advance(300); // its loss is still live
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, next)]); // a lone toggle, a call of its own
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('within ONE call, a lone field leaving together with a form from the same parent is not a toggle (an AND over the call, not the last record)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'user' }))),
      removal(parent, secret()), // last, and lone
      addition(parent, next),
    ]);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('what an earlier loss of the same parent was does not outlive that loss', () => {
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'user' }))),
    ]); // a form left
    advance(1500); // its loss is over
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, next)]); // a lone toggle now
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });
});

// #803 item 3, round 3 review (probes P1 to P4): a show-password toggle replaces a FIELD ROW, not a form or a page.
describe('a toggle replaces a field row, not a login form or a page (#803 item 3)', () => {
  const loginForm = () =>
    make('form', {}, [
      input({ type: 'hidden', name: 'username' }),
      make('label', {}, [secret()]),
      make('label', {}, [input({ type: 'checkbox' })]),
      make('button'),
    ]);
  const dashboard = (search: Fake) =>
    make('div', {}, [
      make('header', {}, [make('a'), make('nav', {}, [make('a'), make('a')]), search]),
      make('main'),
    ]);

  it('P1: an identifier-first login (a form with a hidden username, a password, a "remember" checkbox, a button) replaced by a small dashboard is a transition: leased, then released', () => {
    for (const row of [make('div', {}, [loginForm()]), loginForm()]) {
      const search = input({ type: 'search' });
      const parent = div();
      latchSensitiveReplacements([removal(parent, row), addition(parent, dashboard(search))]);
      expect(isLatchedSensitiveInput(search)).toBe(true); // inside the window
      advance(2001);
      expect(isLatchedSensitiveInput(search)).toBe(false);
      forgetRecentReplacements();
    }
  });

  it('P1b: the same login replaced by an empty shell that is filled in a moment later (the add climb) is a transition too', () => {
    const parent = div();
    const shell = div();
    const search = input({ type: 'search' });
    latchSensitiveReplacements([
      removal(parent, make('div', {}, [loginForm()])),
      addition(parent, shell),
    ]);
    advance(100);
    const header = make('header', {}, [search]);
    shell.inner.push(header);
    latchSensitiveReplacements([addition(shell, header)]);
    advance(2001);
    expect(isLatchedSensitiveInput(search)).toBe(false);
  });

  it('an EXPLICIT submit control makes a row a form: a "Sign in" button in the removed row, or an arriving one', () => {
    const next = input({ type: 'text' });
    const lost = make('div', {}, [secret(), make('button', { type: 'submit' })]);
    const parent = div();
    latchSensitiveReplacements([removal(parent, lost), addition(parent, next)]);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
    forgetRecentReplacements();
    const arriving = input({ type: 'text' });
    const row = make('div', {}, [arriving, input({ type: 'submit' })]);
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, row)]);
    advance(2001);
    expect(isLatchedSensitiveInput(arriving)).toBe(false);
  });

  it('the selector for a form or a submit control is exact (each part is needed: a form, an input submit, a button submit)', () => {
    const asked: string[] = [];
    const row = make('div', {}, [secret()]);
    const base = row.querySelector as (this: Fake, selector: string) => unknown;
    row.querySelector = function (this: Fake, selector: string) {
      asked.push(selector);
      return base.call(this, selector);
    } as never;
    latchSensitiveReplacements([removal(div(), row)]);
    expect(asked).toContain('form,input[type=submit i],button[type=submit i]');
    for (const submit of [
      input({ type: 'submit' }),
      make('button', { type: 'submit' }),
      make('form'),
    ]) {
      const next = input({ type: 'text' });
      const parent = div();
      latchSensitiveReplacements([
        removal(parent, make('div', {}, [secret(), submit])),
        addition(parent, next),
      ]);
      advance(2001);
      expect(isLatchedSensitiveInput(next)).toBe(false);
      forgetRecentReplacements();
    }
  });

  it('a page-sized subtree is refused by the walk BEFORE any selector runs over it', () => {
    const page = make('div', {}, [secret(), ...Array.from({ length: 100 }, () => make('p'))]);
    const asked = vi.spyOn(page, 'querySelector');
    latchSensitiveReplacements([removal(div(), page)]);
    expect(asked.mock.calls.some((c) => String(c[0]).startsWith('form,'))).toBe(false);
  });

  it('P4: re-judging an add only UPGRADES it: a page-shaped add under a lease is not renewed by a later lone removal', () => {
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'u' }))),
    ]); // a form left
    const page = make('div', {}, [
      input({ type: 'text' }),
      ...Array.from({ length: 40 }, () => make('p')),
    ]);
    const field = page.inner[0] as Fake;
    latchSensitiveReplacements([addition(parent, page)]); // leased at t0
    expect(isLatchedSensitiveInput(field)).toBe(true);
    advance(800); // still inside the 1 s window the add is remembered for
    latchSensitiveReplacements([removal(parent, secret())]); // a lone verdict: the add is judged again, and is still a page
    advance(1300); // 2.1 s after the take (a renewed lease would hold to 2.8 s)
    expect(isLatchedSensitiveInput(field)).toBe(false);
  });

  it('a classic email + password form replaced by a text field is a transition: leased, then released', () => {
    const next = input({ type: 'text' });
    const parent = div();
    latchSensitiveReplacements([
      removal(
        parent,
        make('form', {}, [input({ type: 'email' }), secret(), make('button', { type: 'submit' })]),
      ),
      addition(parent, next),
    ]);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('P2: a "show passwords" re-render of a password and its confirmation (a group) is a toggle, whether it arrives as one subtree or as siblings', () => {
    const lostGroup = () =>
      make('div', {}, [make('label', {}, [secret()]), make('label', {}, [secret()])]);
    const a = input({ type: 'text' });
    const b = input({ type: 'text' });
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, lostGroup()),
      addition(parent, make('div', {}, [make('label', {}, [a]), make('label', {}, [b])])),
    ]);
    advance(60_000);
    expect(isLatchedSensitiveInput(a)).toBe(true);
    expect(isLatchedSensitiveInput(b)).toBe(true);
    forgetRecentReplacements();
    const c = input({ type: 'text' });
    const d = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, lostGroup()),
      addition(parent, make('span', {}, [c]), make('span', {}, [d])),
    ]);
    advance(60_000);
    expect(isLatchedSensitiveInput(c)).toBe(true);
    expect(isLatchedSensitiveInput(d)).toBe(true);
  });

  it('P2: a password and its confirmation leaving as two records of one call are one group (the controls add up across the call)', () => {
    const a = input({ type: 'text' });
    const b = input({ type: 'text' });
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, make('label', {}, [secret()])),
      removal(parent, make('label', {}, [secret()])),
      addition(parent, make('div', {}, [a, b])),
    ]);
    advance(60_000);
    expect(isLatchedSensitiveInput(a)).toBe(true);
    expect(isLatchedSensitiveInput(b)).toBe(true);
  });

  it('P2: three text controls arriving for two secrets is more than the group that left', () => {
    const a = input({ type: 'text' });
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, make('div', {}, [secret(), secret()])),
      addition(parent, make('div', {}, [a, input({ type: 'text' }), input({ type: 'text' })])),
    ]);
    advance(2001);
    expect(isLatchedSensitiveInput(a)).toBe(false);
  });

  it('P3: a control kept out of sight (a hidden username hint) is not a control, on either side', () => {
    const hiddenOnes: Attrs[] = [
      { type: 'text', autocomplete: 'username', style: 'display:none' },
      { type: 'text', autocomplete: 'username', style: 'display: none' },
      { type: 'text', autocomplete: 'username', hidden: '' },
      { type: 'text', autocomplete: 'username', 'aria-hidden': 'true' },
    ];
    for (const hidden of hiddenOnes) {
      const next = input({ type: 'text' });
      latchSensitiveReplacements([removal(div(), make('div', {}, [input(hidden), secret()]))]);
      forgetRecentReplacements();
      const parent = div();
      latchSensitiveReplacements([
        removal(
          parent,
          make('div', {}, [input(hidden), secret(), make('button', { type: 'button' })]),
        ),
        addition(parent, make('div', {}, [input(hidden), next])),
      ]);
      advance(60_000);
      expect(isLatchedSensitiveInput(next), JSON.stringify(hidden)).toBe(true);
      forgetRecentReplacements();
    }
  });

  it('P4: an add that came first under a lease (an earlier call took a FORM from the parent) is upgraded when a later call says the loss was a lone field', () => {
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'u' }))),
    ]); // a form left
    advance(200);
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]); // add-first: leased
    advance(150);
    latchSensitiveReplacements([removal(parent, secret())]); // the lone field leaves: a toggle
    advance(60_000);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('P4: ... and stays on its lease when that later removal was not a lone field either', () => {
    const parent = div();
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'u' }))),
    ]);
    advance(200);
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, next)]);
    advance(150);
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'v' }))),
    ]);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a lone verdict for one parent does not upgrade an add that is leased under ANOTHER parent', () => {
    const one = div();
    const two = div();
    latchSensitiveReplacements([removal(one, div(secret(), input({ type: 'text', name: 'u' })))]);
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(one, next)]); // leased under `one`
    latchSensitiveReplacements([removal(two, secret())]); // a lone loss elsewhere
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('an unreadable removal alone is a field row of any number of fields; beside a form in the same call it does not undo the form', () => {
    const unreadable = () => {
      const node = div();
      node.querySelectorAll = (() => {
        throw new Error('hostile');
      }) as never;
      return node;
    };
    const many = make('div', {}, [
      input({ type: 'text' }),
      input({ type: 'text' }),
      input({ type: 'text' }),
    ]);
    const parent = div();
    latchSensitiveReplacements([removal(parent, unreadable()), addition(parent, many)]);
    advance(60_000);
    expect(isLatchedSensitiveInput(many.inner[0])).toBe(true); // the count of what left is unknown: no bound on what comes
    forgetRecentReplacements();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, div(secret(), input({ type: 'text', name: 'u' }))),
      removal(parent, unreadable()),
      addition(parent, next),
    ]);
    advance(2001);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });
});

describe('open shadow roots (#803 item 4)', () => {
  /** A custom element hosting an OPEN shadow root with these inner nodes. */
  const host = (...inner: Fake[]): Fake => {
    const el = make('my-field', {});
    el.shadowRoot = make('#shadow-root', {}, inner);
    return el;
  };

  it('a removed host whose shadow root held the secret marks the parent lost: a light input added there is latched', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, host(secret())), addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a replacement host whose shadow root holds the new input latches it (the swap of one custom element for another)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const out = latchSensitiveReplacements([
      removal(parent, host(secret())),
      addition(parent, host(next)),
    ]);
    expect(out).toEqual([next]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
    expect(isLatchLeased(next)).toBe(false); // a lone field for a lone field: a toggle, for good
  });

  it('the replacement host is filled in a LATER batch (a record from its observed shadow root): matched through its remembered add and the host', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const replacement = host();
    latchSensitiveReplacements([removal(parent, host(secret())), addition(parent, replacement)]);
    const root = replacement.shadowRoot as Fake;
    (root as unknown as { nodeType: number; host: Fake }).nodeType = 11; // a real shadow root is a fragment with a host
    (root as unknown as { host: Fake }).host = replacement;
    root.inner.push(next);
    latchSensitiveReplacements([addition(root, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('add first (an animated swap): the replacement host first, the removal of the old one after', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, host(next))]);
    latchSensitiveReplacements([removal(parent, host(secret()))]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a nested host (a shadow root inside a shadow root) is read too', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, div(host(host(secret())))),
      addition(parent, div(host(host(next)))),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the host element itself, removed directly, is read (not only its descendants)', () => {
    const parent = div();
    const removedHost = host(secret());
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, removedHost), addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a removed host whose shadow root held NO secret marks nothing lost', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, host(input({ type: 'text' }))),
      addition(parent, next),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('an unrelated host added elsewhere is not latched', () => {
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(div(), host(secret())), addition(div(), host(next))]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a host with a CLOSED shadow root (shadowRoot is null) is a known limit: nothing is read, nothing throws', () => {
    const closed = make('my-field', {});
    closed.shadowRoot = null;
    const parent = div();
    const next = input({ type: 'text' });
    expect(() =>
      latchSensitiveReplacements([removal(parent, closed), addition(parent, next)]),
    ).not.toThrow();
    expect(isLatchedSensitiveInput(next)).toBe(false);
  });

  it('a shadowRoot getter that throws does not take the light inputs down with it', () => {
    const parent = div();
    const bad = make('my-field', {});
    Object.defineProperty(bad, 'shadowRoot', {
      get() {
        throw new Error('hostile');
      },
    });
    const next = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, div(bad, secret())), // the light secret still marks the parent
      addition(parent, next),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('the walk is bounded: the 4096th element read (the removed node counts as one) is read, the 4097th is not (documented limit)', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const lastRead = host(secret());
    latchSensitiveReplacements([
      removal(parent, div(...Array.from({ length: 4094 }, () => div()), lastRead)),
      addition(parent, next),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
    forgetRecentReplacements();
    const tooLate = input({ type: 'text' });
    latchSensitiveReplacements([
      removal(parent, div(...Array.from({ length: 4095 }, () => div()), host(secret()))),
      addition(parent, tooLate),
    ]);
    expect(isLatchedSensitiveInput(tooLate)).toBe(false);
  });

  it('the walk depth is bounded: the 8th shadow level is read, the 9th is not', () => {
    const nest = (wraps: number): Fake => {
      let nested: Fake = host(secret());
      for (let i = 0; i < wraps; i += 1) nested = host(nested);
      return nested;
    };
    const parent = div();
    const eighth = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, nest(7)), addition(parent, eighth)]);
    expect(isLatchedSensitiveInput(eighth)).toBe(true);
    forgetRecentReplacements();
    const ninth = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, nest(8)), addition(parent, ninth)]);
    expect(isLatchedSensitiveInput(ninth)).toBe(false);
  });

  it('a host filled at creation (its own shadow root) survives a burst of empties: the input it holds is matched when the old one leaves', () => {
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, host(next))]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]);
    latchSensitiveReplacements([removal(parent, host(secret()))]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a root deeper down classifies as empty (a known limit): pushed out by a burst it still anchors a later fill', () => {
    const parent = div();
    const inner = input({ type: 'text' });
    const wrapper = div(host(inner));
    latchSensitiveReplacements([addition(parent, wrapper)]);
    latchSensitiveReplacements([addition(div(), ...empties(70))]);
    latchSensitiveReplacements([removal(parent, host(secret()))]);
    expect(isLatchedSensitiveInput(inner)).toBe(false);
  });

  it('the shadow budget is shared by one call: a removed node past it has its open shadow roots skipped (documented limit), while its light tree is still read in full', () => {
    const parents = Array.from({ length: 5 }, () => div());
    const nexts = parents.map(() => input({ type: 'text' }));
    const big = () => div(...Array.from({ length: 4094 }, () => div()), host(secret()));
    latchSensitiveReplacements([
      ...parents.map((p) => removal(p, big())),
      ...parents.map((p, i) => addition(p, nexts[i])),
    ]);
    expect(nexts.map((n) => isLatchedSensitiveInput(n))).toEqual([true, true, true, true, false]);
  });

  it('past the shadow budget the LIGHT tree is still read: a secret removed after it is spent still marks its parent and its key', () => {
    const parents = Array.from({ length: 6 }, () => div());
    const big = () => div(...Array.from({ length: 4094 }, () => div()), host(secret()));
    const lightParent = div();
    const lost = input({ type: 'password', id: 'f1' });
    const next = input({ type: 'text', id: 'f1' });
    latchSensitiveReplacements([
      ...parents.map((p) => removal(p, big())),
      removal(lightParent, lost),
      addition(lightParent, next),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('older key-only adds cannot starve the toggle: a wrapper around a shadow host added LAST is still read', () => {
    const parent = div();
    const old = Array.from({ length: 10 }, () => div(...Array.from({ length: 4094 }, () => div())));
    for (const o of old) latchSensitiveReplacements([addition(div(), o)]);
    const next = input({ type: 'text', id: 'f1' });
    latchSensitiveReplacements([
      removal(parent, input({ type: 'password', id: 'f1' })),
      addition(parent, div(host(next))),
    ]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('openShadowRootsIn has a budget of its own: a call whose matching spent the latch budget does not starve it', () => {
    const old = Array.from({ length: 18 }, () => div(...Array.from({ length: 4094 }, () => div())));
    for (const o of old) latchSensitiveReplacements([addition(div(), o)]);
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'f1' }))]); // matching reads every old add: the budget is spent
    const inner = host();
    const outer = host(div(inner));
    expect(openShadowRootsIn(div(outer))).toEqual([outer.shadowRoot, inner.shadowRoot]);
  });

  it('shadow inputs found are returned for the consumers that stamp them, once', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const replacement = host(next);
    const out = latchSensitiveReplacements([
      removal(parent, host(secret())),
      addition(parent, replacement),
    ]);
    expect(out).toEqual([next]);
    expect(latchSensitiveReplacements([])).toEqual([next]);
  });

  describe('the platform shadowRoot getter, bound at load', () => {
    const loadWithGetter = async (get: ((this: unknown) => unknown) | undefined) => {
      const proto: Record<string, unknown> = {};
      if (get !== undefined)
        Object.defineProperty(proto, 'shadowRoot', { get, configurable: true });
      vi.stubGlobal(
        'Element',
        Object.assign(function Element() {}, { prototype: proto }),
      );
      vi.resetModules();
      return import('./sensitive-replacement');
    };
    afterEach(() => vi.unstubAllGlobals());

    it('answers through the platform getter, which a property redefined on the host element cannot decoy (a closed root stays unseen)', async () => {
      const real = make('x-a', {});
      const root = make('#r', {});
      const lie = Object.defineProperty(make('x-b', {}), 'shadowRoot', { value: null });
      const mod = await loadWithGetter(function (this: unknown) {
        return this === real ? root : null;
      });
      Object.defineProperty(real, 'shadowRoot', { value: null }); // the page shadows the property: the platform still answers
      expect(mod.openShadowRootsIn(div(real, lie))).toEqual([root]);
    });

    it('lists the hosts below a scope whose own querySelectorAll was redefined (the platform query is read first)', async () => {
      const h = host();
      const scope = div(h);
      scope.querySelectorAll = () => [];
      const element = Object.assign(function Element() {}, {
        prototype: {
          querySelectorAll(this: unknown) {
            return this === scope ? [h] : [];
          },
        },
      });
      vi.stubGlobal('Element', element);
      vi.resetModules();
      const mod = await import('./sensitive-replacement');
      expect(mod.openShadowRootsIn(scope)).toEqual([h.shadowRoot]);
    });

    it('falls back to the property where the platform getter rejects the node (not an Element)', async () => {
      const mod = await loadWithGetter(() => {
        throw new TypeError('Illegal invocation');
      });
      const h = host();
      expect(mod.openShadowRootsIn(div(h))).toEqual([h.shadowRoot]);
    });

    it('falls back to the property where the host has no such getter, and a property that throws is no root', async () => {
      const mod = await loadWithGetter(undefined);
      const h = host();
      const bad = make('x-c', {});
      Object.defineProperty(bad, 'shadowRoot', {
        get() {
          throw new Error('hostile');
        },
      });
      expect(mod.openShadowRootsIn(div(h, bad))).toEqual([h.shadowRoot]);
    });

    it('reads no getter where reading Element itself throws', async () => {
      vi.stubGlobal('Element', undefined);
      Object.defineProperty(globalThis, 'Element', {
        get() {
          throw new Error('hostile');
        },
        configurable: true,
      });
      vi.resetModules();
      const mod = await import('./sensitive-replacement');
      const h = host();
      expect(mod.openShadowRootsIn(div(h))).toEqual([h.shadowRoot]);
      delete (globalThis as { Element?: unknown }).Element;
    });
  });

  describe('openShadowRootsIn (for an observer that has to watch them)', () => {
    it('lists the open roots of a node and of what it holds, nested ones too, and the node itself', () => {
      const innerHost = host();
      const outer = host(div(innerHost));
      const root = outer.shadowRoot as Fake;
      const wrapper = div(outer);
      expect(openShadowRootsIn(wrapper)).toEqual([root, innerHost.shadowRoot]);
      expect(openShadowRootsIn(outer)).toEqual([root, innerHost.shadowRoot]);
    });

    it('lists nothing for a node without a shadow root, a closed one, a primitive, or a node that cannot be queried', () => {
      const closed = make('my-field', {});
      closed.shadowRoot = null;
      expect(openShadowRootsIn(div(closed, input({})))).toEqual([]);
      expect(openShadowRootsIn('x')).toEqual([]);
      expect(openShadowRootsIn(undefined)).toEqual([]);
      const unreadable = div();
      unreadable.querySelectorAll = () => {
        throw new Error('unreadable');
      };
      expect(openShadowRootsIn(unreadable)).toEqual([]);
      expect(openShadowRootsIn({ nodeType: 3 })).toEqual([]);
    });

    it('is bounded like the input walk', () => {
      const many = Array.from({ length: 4096 }, () => div());
      expect(openShadowRootsIn(div(...many, host()))).toEqual([]);
    });
  });
});

// #907: a page's own top-level `class Map` names it for every script, so a `new Map` at call time throws (or lies) on every
// batch of an ordinary page. The constructor is the one the script loaded with.
describe('a page that shadows Map after the SDK loaded', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('still latches a replacement, with no state from before', () => {
    const NativeMap = Map;
    const parent = div();
    const secret = make('input', { type: 'password' });
    const shown = make('input', { type: 'text' });
    vi.stubGlobal(
      'Map',
      class {
        constructor() {
          throw new Error('page');
        }
      },
    );
    let failure: unknown;
    try {
      latchSensitiveReplacements([
        { type: 'childList', target: parent, removedNodes: [secret], addedNodes: [shown] },
      ]);
    } catch (error) {
      failure = error;
    }
    vi.stubGlobal('Map', NativeMap);
    expect(failure).toBeUndefined();
    expect(isLatchedSensitiveInput(shown)).toBe(true);
  });
});

// The latch runs on every mutation batch, and a page may replace how a list iterates (#907): the lists are walked by index.
describe('lists are read by index and platform length, not by their iterator', () => {
  const uniterable = <T>(...items: T[]): T[] =>
    Object.assign([...items], {
      [Symbol.iterator]: () => [][Symbol.iterator]() as ArrayIterator<T>,
    });

  it('latches a swap though the records and their node lists iterate as empty', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const records = uniterable(
      { ...removal(parent), removedNodes: uniterable<unknown>(secret()), addedNodes: uniterable() },
      { ...addition(parent), addedNodes: uniterable<unknown>(next), removedNodes: uniterable() },
    );
    latchSensitiveReplacements(records);
    expect(isSensitiveInput(next)).toBe(true);
  });

  it('finds the inputs of a wrapper whose listing iterates as empty', () => {
    const parent = div();
    const next = input({ type: 'text' });
    const wrapper = div(next);
    const listed = wrapper.querySelectorAll;
    wrapper.querySelectorAll = (selector) => uniterable(...listed.call(wrapper, selector));
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]);
    expect(isSensitiveInput(next)).toBe(true);
  });

  const withNodeList = async (
    NodeList: unknown,
  ): Promise<typeof import('./sensitive-replacement')> => {
    vi.stubGlobal('NodeList', NodeList);
    vi.resetModules();
    return import('./sensitive-replacement');
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('counts a platform list by the length getter the platform had at load, whatever it answers now', async () => {
    class NodeList {
      readonly [index: number]: unknown;
      constructor(readonly size: number) {}
      get length(): number {
        if (!(this instanceof NodeList)) throw new TypeError('Illegal invocation');
        return this.size;
      }
    }
    const { listLength } = await withNodeList(NodeList);
    const list = new NodeList(2);
    Object.defineProperty(NodeList.prototype, 'length', { get: () => 0 });
    expect(listLength(list)).toBe(2);
    expect(listLength(['a'])).toBe(1); // not a platform list: its own
  });

  it('reads the listed inputs and hosts of a node by the platform length', async () => {
    const lengths = new WeakMap<object, number>();
    class NodeList {
      get length(): number {
        const n = lengths.get(this);
        if (n === undefined) throw new TypeError('Illegal invocation');
        return n;
      }
    }
    const fresh = await withNodeList(NodeList);
    const sensitive = await import('./sensitive-input');
    fresh.useReplacementClock(() => 0);
    /** A platform list whose own `length` says it is empty. */
    const list = <T>(...items: T[]): T[] => {
      const out = Object.assign({ length: 0 }, items) as unknown as T[];
      lengths.set(out, items.length);
      return out;
    };
    const listing = (node: Fake): Fake => {
      const listed = node.querySelectorAll;
      node.querySelectorAll = (selector) => list(...listed.call(node, selector));
      return node;
    };
    const parent = div();
    const next = input({ type: 'text' });
    fresh.latchSensitiveReplacements([
      removal(parent, secret()),
      addition(parent, listing(div(next))),
    ]);
    expect(sensitive.isSensitiveInput(next)).toBe(true);
    const root = listing(div());
    const host = div();
    host.shadowRoot = root;
    expect(fresh.openShadowRootsIn(listing(div(host)))).toEqual([root]);
    fresh.useReplacementClock(undefined);
  });

  // `.call` is the page's to replace; a length of 0 from it would hide a field without a throw
  const withNoCall = <T>(run: () => T): T => {
    const call = Function.prototype.call;
    try {
      Function.prototype.call = () => 0;
      return run();
    } finally {
      Function.prototype.call = call;
    }
  };

  it('counts a platform list and queries an element though Function.prototype.call was replaced', async () => {
    class NodeList {
      readonly [index: number]: unknown;
      get length(): number {
        if (!(this instanceof NodeList)) throw new TypeError('Illegal invocation');
        return 2;
      }
    }
    const next = input({ type: 'text' });
    class Element {
      querySelectorAll(selector: string): unknown[] {
        return selector === 'input' ? [next] : [];
      }
    }
    vi.stubGlobal('Element', Element);
    const fresh = await withNodeList(NodeList);
    const sensitive = await import('./sensitive-input');
    const list = new NodeList();
    expect(withNoCall(() => fresh.listLength(list))).toBe(2);
    // the element's own listing answers nothing: only the platform's query finds the field
    const parent = div();
    const wrapper = { ...div(), querySelectorAll: () => [] };
    withNoCall(() =>
      fresh.latchSensitiveReplacements([removal(parent, secret()), addition(parent, wrapper)]),
    );
    expect(sensitive.isSensitiveInput(next)).toBe(true);
  });

  it('reads a node’s own listing though Function.prototype.call was replaced', () => {
    const parent = div();
    const next = input({ type: 'text' });
    withNoCall(() =>
      latchSensitiveReplacements([removal(parent, secret()), addition(parent, div(next))]),
    );
    expect(isSensitiveInput(next)).toBe(true);
  });

  it('counts by the own length where there is no platform list, or reading it fails', async () => {
    for (const NodeList of [
      undefined,
      class {},
      {
        get prototype(): never {
          throw new Error('no');
        },
      },
    ]) {
      const { listLength } = await withNodeList(NodeList);
      expect(listLength(['a', 'b'])).toBe(2);
    }
  });
});

describe('the evicted books give up their oldest without a new iterator per eviction (#991)', () => {
  /** Each node under its own parent, so each one pushed out of `evicted` leaves its own trace. */
  const addEach = (nodes: Fake[], parents: Fake[] = nodes.map(() => div())) =>
    latchSensitiveReplacements(nodes.map((node, i) => addition(parents[i], node)));

  /**
   * What went through the books, read off the Map calls. A node is set and deleted first in `adds`, then in `evicted`: its second
   * set is its way into `evicted` and its second delete its way out.
   */
  const watch = () => {
    const calls = { set: new Map<unknown, number>(), delete: new Map<unknown, number>() };
    const entered: unknown[] = [];
    const left: unknown[] = [];
    const traced: unknown[] = [];
    const set = Map.prototype.set;
    const remove = Map.prototype.delete;
    const second = (kind: 'set' | 'delete', key: unknown, into: unknown[]) => {
      const seen = Reflect.apply(Map.prototype.get, calls[kind], [key]) ?? 0;
      Reflect.apply(set, calls[kind], [key, seen + 1]);
      if (seen === 1) into.push(key);
    };
    const spies = [
      vi.spyOn(Map.prototype, 'set').mockImplementation(function (
        this: Map<unknown, unknown>,
        k,
        v,
      ) {
        second('set', k, entered);
        return Reflect.apply(set, this, [k, v]);
      }),
      vi.spyOn(Map.prototype, 'delete').mockImplementation(function (
        this: Map<unknown, unknown>,
        k,
      ) {
        const removed: boolean = Reflect.apply(remove, this, [k]);
        if (removed) {
          second('delete', k, left); // only what was there: the call also deletes a node it never evicted
          traced.push(k);
        }
        return removed;
      }),
    ];
    return {
      entered,
      left,
      deleted: traced,
      stop: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  };

  /** Fakes look alike, so an order is compared by identity: each key as its place in `of` (-1: not one of them). */
  const places = (of: unknown[], keys: unknown[]) => keys.map((key) => of.indexOf(key));
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

  /** Every way of walking a Map from its start. */
  const walks = () => {
    const kept: unknown[] = [];
    walkCalls.books = kept;
    const spies = [vi.spyOn(Map.prototype, 'values'), vi.spyOn(Map.prototype, Symbol.iterator)];
    return {
      count: () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, kept.length),
      stop: () => {
        walkCalls.books = undefined;
        for (const spy of spies) spy.mockRestore();
      },
    };
  };
  const holders = (n: number) => Array.from({ length: n }, () => div(input({ type: 'text' })));

  it.each([
    ['holding no input', empties, 64],
    ['holding an input', holders, 256],
  ])('one batch of adds %s takes a fixed few iterators, however many it evicts', (_name, make, kept) => {
    const nodes = make(3000); // some 2900 leave `adds`, some 1800 leave `evicted`, hundreds leave the traces
    const taken = walks();
    try {
      addEach(nodes);
      expect(taken.count()).toBeLessThan(24);
    } finally {
      taken.stop();
    }
    expect(rememberedReplacementCount()).toBe(kept + 1024 + 1024);
  });

  it('a batch that overflows neither evicted book takes no iterator over one', () => {
    const books: unknown[] = [];
    walkCalls.books = books;
    try {
      addEach(empties(1000)); // past the cap on `adds`, not past the one on `evicted`
    } finally {
      walkCalls.books = undefined;
    }
    expect(books.filter((map) => (map as Map<unknown, unknown>).size > 0)).toEqual([]);
  });

  it('each trim takes its own iterators: none is held over to the next call', () => {
    addEach(empties(3000)); // both evicted books are full from here
    const books: unknown[] = [];
    walkCalls.books = books;
    try {
      addEach(empties(3000));
    } finally {
      walkCalls.books = undefined;
    }
    const ofFullBooks = books.filter((map) => (map as Map<unknown, unknown>).size === 1024);
    expect(new Set(ofFullBooks).size).toBe(2);
    expect(ofFullBooks).toHaveLength(2);
  });

  it('empties and input holders pushed out in ONE call each leave oldest first', () => {
    const plain = empties(1500);
    const held = holders(1500);
    const books = watch();
    try {
      latchSensitiveReplacements([addition(div(), ...plain, ...held)]);
    } finally {
      books.stop();
    }
    // the empties pass goes first (1436 leave `adds`, 412 of them `evicted`), then the holders pass (1244 more of each)
    expect(places([...plain.slice(0, 1436), ...held], books.left)).toEqual(
      upTo(1436 + 1244 - 1024),
    );
  });

  it('evicted adds and traces leave oldest first, within a batch and across batches', () => {
    const nodes = empties(3000);
    const parents = nodes.map(() => div());
    const books = watch();
    try {
      addEach(nodes.slice(0, 1500), parents.slice(0, 1500));
      addEach(nodes.slice(1500), parents.slice(1500));
    } finally {
      books.stop();
    }
    expect(places(nodes, books.left)).toEqual(upTo(3000 - 64 - 1024));
    const traces = places(parents, books.deleted).filter((place) => place >= 0);
    expect(traces).toEqual(upTo(3000 - 64 - 1024 - 1024));
  });

  it('a node added again while evicted gives up its place: the next oldest goes first', () => {
    const nodes = empties(1088); // 64 stay in `adds`, 1024 fill `evicted`
    addEach(nodes);
    addEach([nodes[0] as Fake]); // back into `adds`; one other takes its room in `evicted`
    const books = watch();
    try {
      addEach(empties(10));
    } finally {
      books.stop();
    }
    // the ten oldest of `adds` move into `evicted`, and `evicted` lets go of its ten oldest: 1 to 10, not 0
    const gone = places(nodes, books.deleted).filter((place) => place >= 0 && place < 64);
    expect(gone).toEqual(upTo(10).map((i) => i + 1));
  });

  it.each([
    [
      'expired and emptied',
      () => {
        advance(1001);
        latchSensitiveReplacements([]);
      },
    ],
    ['cleared by forgetting', () => forgetRecentReplacements()],
  ])('books %s start again at their own oldest', (_name, empty) => {
    addEach(empties(2500));
    empty();
    expect(rememberedReplacementCount()).toBe(0);
    const nodes = empties(1100);
    const parents = nodes.map(() => div());
    const books = watch();
    try {
      addEach(nodes, parents);
    } finally {
      books.stop();
    }
    expect(places(nodes, books.left)).toEqual(upTo(1100 - 64 - 1024));
    expect(rememberedReplacementCount()).toBe(64 + 1024 + 12);
  });

  it('a call made from inside an eviction (a page hook) leaves the order and the bounds as they were', () => {
    const nodes = empties(2000);
    const trigger = nodes[1500] as Fake; // asked once to be classified, again just before it is evicted
    let asked = 0;
    trigger.querySelector = () => {
      asked += 1;
      if (asked === 2) addEach(empties(30));
      return null;
    };
    const books = watch();
    try {
      addEach(nodes);
    } finally {
      books.stop();
    }
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(books.left.length).toBeGreaterThan(800);
    const left = books.left.map((node) => books.entered.indexOf(node));
    expect(left).toEqual(upTo(left.length));
    expect(rememberedReplacementCount()).toBe(2030);
  });

  it('the next oldest added again from inside an eviction are passed over, and the order goes on after them', () => {
    const nodes = empties(2000);
    const trigger = nodes[1500] as Fake;
    let asked = 0;
    let head = 0;
    const books = watch();
    trigger.querySelector = () => {
      asked += 1;
      if (asked === 2) {
        head = books.left.length; // these ten are the next that would leave
        addEach(nodes.slice(head, head + 10));
      }
      return null;
    };
    try {
      addEach(nodes);
    } finally {
      books.stop();
    }
    expect(head).toBeGreaterThan(100);
    const left = places(nodes, books.left);
    expect(left.length).toBeGreaterThan(head + 10);
    expect(left).toEqual(upTo(left.length));
    expect(rememberedReplacementCount()).toBe(2000);
  });

  it('an outer trim goes on reading after a call from inside it took from under it', () => {
    const old = empties(1000);
    addEach(old); // t = 0
    advance(500);
    const nodes = empties(2000);
    const trigger = nodes[200] as Fake;
    let asked = 0;
    trigger.querySelector = () => {
      asked += 1;
      if (asked === 2) {
        advance(501); // t = 1001: what came at t = 0 is due, and a call that adds nothing only expires it
        latchSensitiveReplacements([]);
      }
      return null;
    };
    const books = watch();
    try {
      addEach(nodes);
    } finally {
      books.stop();
    }
    expect(asked).toBeGreaterThanOrEqual(2);
    // the 1000 old ones expired from under the outer trim, which then pushed out the oldest of what was left, in order
    const pushed = places(nodes, books.left).filter((place) => place >= 0);
    expect(pushed).toEqual(upTo(2000 - 64 - 1024));
    expect(rememberedReplacementCount()).toBe(2000);
  });

  type Walk = (this: Map<unknown, unknown>) => Iterable<unknown>;
  const copy = (real: Walk): Walk =>
    function () {
      return [...Reflect.apply(real, this, [])][Symbol.iterator]();
    };
  const array = (real: Walk): Walk =>
    function () {
      return [...Reflect.apply(real, this, [])];
    };
  const nothing = (): Walk => () => [][Symbol.iterator]();
  it.each([
    ['a copy', copy],
    ['an array', array],
    ['nothing', nothing],
  ])('a page that later makes Map keys() and entries() hand out %s changes nothing about what is evicted', (_name, fake) => {
    const spies = (['keys', 'entries'] as const).map((name) => {
      const handOut = fake(Map.prototype[name] as Walk) as never; // of the method as it is BEFORE the spy takes its place
      return vi.spyOn(Map.prototype, name).mockImplementation(handOut);
    });
    const nodes = empties(3000);
    const parents = nodes.map(() => div());
    const books = watch();
    try {
      addEach(nodes.slice(0, 1500), parents.slice(0, 1500));
      addEach(nodes.slice(1500), parents.slice(1500));
    } finally {
      books.stop();
      for (const spy of spies) spy.mockRestore();
    }
    expect(places(nodes, books.left)).toEqual(upTo(3000 - 64 - 1024));
    expect(places(parents, books.deleted).filter((place) => place >= 0)).toEqual(
      upTo(3000 - 64 - 1024 - 1024),
    );
    expect(rememberedReplacementCount()).toBe(64 + 1024 + 1024);
  });

  it('a page that later makes Map get() answer nothing gets no throw out of an eviction', () => {
    const nodes = empties(3000);
    const parents = nodes.map(() => div());
    const get = vi.spyOn(Map.prototype, 'get').mockImplementation(() => undefined);
    try {
      expect(() => addEach(nodes, parents)).not.toThrow();
    } finally {
      get.mockRestore();
    }
    expect(rememberedReplacementCount()).toBe(64 + 1024 + 1024);
  });

  it('a page that later makes Map delete() do nothing gets no throw, however many adds share a parent', () => {
    addEach(empties(2300)); // the trace book is full
    const remove = vi.spyOn(Map.prototype, 'delete').mockImplementation(() => false);
    try {
      expect(() => {
        for (let i = 0; i < 3; i += 1)
          latchSensitiveReplacements([addition(div(), ...empties(3000))]);
      }).not.toThrow();
    } finally {
      remove.mockRestore();
    }
  });

  it('a page that later makes a Map iterator step twice at a time gets no throw and no extra growth', () => {
    const proto = Object.getPrototypeOf(new Map().keys()) as { next: (this: unknown) => unknown };
    const real = proto.next;
    const batches = Array.from({ length: 4 }, () => empties(3000));
    proto.next = function () {
      Reflect.apply(real, this, []);
      return Reflect.apply(real, this, []);
    };
    try {
      const counts = batches.map((nodes) => {
        addEach(nodes);
        return rememberedReplacementCount();
      });
      // what a fresh iterator per eviction gives: the books skip entries (every walk of a Map does), the evictions lose none
      expect(counts).toEqual([3000, 4298, 4673, 4861]);
    } finally {
      proto.next = real;
    }
  });
});

describe('a page Map that was there before the SDK loaded (#991)', () => {
  const NativeMap = Map;
  type Walk = () => unknown;
  /** A walk of the page's own: each iterator carries its OWN `next`, bound to the Map it was made from. */
  const closure = (walk: Walk): Walk =>
    function (this: Map<unknown, unknown>) {
      const real = Reflect.apply(walk, this, []) as Iterator<unknown>;
      return { next: () => real.next(), [Symbol.iterator]: () => real };
    };
  const snapshot = (walk: Walk): Walk =>
    function (this: Map<unknown, unknown>) {
      return [...(Reflect.apply(walk, this, []) as Iterable<unknown>)][Symbol.iterator]();
    };
  const pageMap = (changes: Record<string, Walk | undefined>): MapConstructor => {
    class PageMap<K, V> extends NativeMap<K, V> {}
    for (const [name, value] of Object.entries(changes)) {
      Object.defineProperty(PageMap.prototype, name, { value, writable: true, configurable: true });
    }
    return PageMap as MapConstructor;
  };
  const keys = NativeMap.prototype.keys as Walk;
  const entries = NativeMap.prototype.entries as Walk;
  /** Follows what is added, one shared `next` and all, but still hands out what was deleted before it got there. */
  const keepsDeleted = ((): Walk => {
    type Held = { map: Map<unknown, unknown>; log: [unknown, unknown][]; at: number };
    const read = (map: Map<unknown, unknown>) => [
      ...(Reflect.apply(entries, map, []) as Iterable<[unknown, unknown]>),
    ];
    const proto = {
      next(this: Held) {
        for (const entry of read(this.map)) {
          if (!this.log.some(([key]) => key === entry[0])) this.log.push(entry);
        }
        const value = this.log[this.at];
        this.at += 1;
        return { value, done: value === undefined };
      },
    };
    return function (this: Map<unknown, unknown>) {
      return Object.assign(Object.create(proto) as object, { map: this, log: read(this), at: 0 });
    };
  })();
  const load = async (PageMap: MapConstructor) => {
    vi.resetModules();
    vi.stubGlobal('Map', PageMap);
    try {
      return await import('./sensitive-replacement');
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  };

  /** One shared `next`, passes over what was deleted, but sees nothing added after it was made. */
  const seesNoneAdded = ((): Walk => {
    type Held = { map: Map<unknown, unknown>; log: [unknown, unknown][]; at: number };
    const proto = {
      next(this: Held) {
        while (
          this.at < this.log.length &&
          !this.map.has((this.log[this.at] as [unknown, unknown])[0])
        )
          this.at += 1;
        const value = this.log[this.at];
        this.at += 1;
        return { value, done: value === undefined };
      },
    };
    return function (this: Map<unknown, unknown>) {
      const log = [...(Reflect.apply(entries, this, []) as Iterable<[unknown, unknown]>)];
      return Object.assign(Object.create(proto) as object, { map: this, log, at: 0 });
    };
  })();

  /** One shared `next` that counts its place in the Map as it is now: a delete behind it makes it skip an entry. */
  const countsItsPlace = ((): Walk => {
    const proto = {
      next(this: { map: Map<unknown, unknown>; at: number }) {
        const value = [...(Reflect.apply(entries, this.map, []) as Iterable<unknown>)][this.at];
        this.at += 1;
        return { value, done: value === undefined };
      },
    };
    return function (this: Map<unknown, unknown>) {
      return Object.assign(Object.create(proto) as object, { map: this, at: 0 });
    };
  })();

  it.each<[string, Record<string, Walk | undefined>]>([
    ['iterators with their own next', { keys: closure(keys), entries: closure(entries) }],
    ['entries() with its own next, keys() native', { entries: closure(entries) }],
    ['walks that hand out a copy', { keys: snapshot(keys), entries: snapshot(entries) }],
    ['no entries()', { entries: undefined }],
    ['entries() handing out an array', { entries: () => [] }],
    ['a walk that hands out deleted entries', { entries: keepsDeleted }],
    ['a walk that counts its place', { entries: countsItsPlace }],
    ['a walk that sees nothing added', { entries: seesNoneAdded }],
  ])('%s: nothing throws and the oldest are still the ones evicted', async (_name, changes) => {
    const page = await load(pageMap(changes));
    const nodes = Array.from({ length: 3000 }, () => div());
    const parents = nodes.map(() => div());
    const adds = (from: number, to: number) =>
      nodes.slice(from, to).map((node, i) => addition(parents[from + i], node));
    const seen = new NativeMap<unknown, number>();
    const departures: unknown[] = [];
    const remove = NativeMap.prototype.delete;
    const spy = vi.spyOn(NativeMap.prototype, 'delete').mockImplementation(function (
      this: Map<unknown, unknown>,
      key,
    ) {
      const removed: boolean = Reflect.apply(remove, this, [key]);
      // a node is deleted from `adds` first: its second departure is the one out of `evicted`
      if (removed) {
        const times = seen.get(key) ?? 0;
        seen.set(key, times + 1);
        if (times === 1) departures.push(key);
      }
      return removed;
    });
    try {
      page.latchSensitiveReplacements(adds(0, 10)); // far below every cap
      expect(page.rememberedReplacementCount()).toBe(10);
      page.latchSensitiveReplacements(adds(10, 1500));
      page.latchSensitiveReplacements(adds(1500, 3000));
    } finally {
      spy.mockRestore();
    }
    expect(departures.map((node) => nodes.indexOf(node as Fake))).toEqual(
      Array.from({ length: 3000 - 64 - 1024 }, (_, i) => i),
    );
    expect(page.rememberedReplacementCount()).toBe(64 + 1024 + 1024);
  });

  it('a walk that keeps deleted entries is not held: a call from inside an eviction deletes ahead of it', async () => {
    const page = await load(pageMap({ entries: keepsDeleted }));
    const old = Array.from({ length: 1088 }, () => div()); // `evicted` is full
    page.latchSensitiveReplacements([addition(div(), ...old)]);
    const nodes = Array.from({ length: 200 }, () => div());
    const trigger = nodes[100] as Fake;
    let asked = 0;
    trigger.querySelector = () => {
      asked += 1;
      // the oldest ten of `evicted` at this point are added again, which deletes them from it
      if (asked === 2) page.latchSensitiveReplacements([addition(div(), ...old.slice(37, 47))]);
      return null;
    };
    expect(() => page.latchSensitiveReplacements([addition(div(), ...nodes)])).not.toThrow();
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(page.rememberedReplacementCount()).toBe(64 + 1024 + 1); // as a fresh walk per eviction leaves it
  });

  it('a bound Map, which has no prototype, loads and latches', async () => {
    const page = await load(NativeMap.bind(null) as MapConstructor);
    const nodes = Array.from({ length: 3000 }, () => div());
    expect(() => page.latchSensitiveReplacements([addition(div(), ...nodes)])).not.toThrow();
    expect(page.rememberedReplacementCount()).toBeGreaterThanOrEqual(64 + 1024);
  });

  it('a Map whose entries() cannot be read off the prototype loads and latches', async () => {
    const PageMap = pageMap({});
    Object.defineProperty(PageMap.prototype, 'entries', {
      configurable: true,
      get(this: Map<unknown, unknown>) {
        void this.size; // throws unless `this` is a real Map, as the prototype is not
        return entries;
      },
    });
    const page = await load(PageMap);
    const nodes = Array.from({ length: 3000 }, () => div());
    expect(() => page.latchSensitiveReplacements([addition(div(), ...nodes)])).not.toThrow();
    expect(page.rememberedReplacementCount()).toBeGreaterThanOrEqual(64 + 1024);
  });

  // (without keys() no call gets through, before #991 as after it: the latch walks its books with it on every batch)
  it.each<[string, Record<string, Walk | undefined>]>([
    ['no keys()', { keys: undefined }],
    ['keys() answering nothing', { keys: () => undefined }],
    ['no entries()', { entries: undefined }],
  ])('a page Map with %s does not fail the load', async (_name, changes) => {
    await expect(load(pageMap(changes))).resolves.toBeDefined();
  });
});
