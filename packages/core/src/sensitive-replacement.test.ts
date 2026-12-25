import { describe, expect, it } from 'vitest';
import { isLatchedSensitiveInput, isSensitiveInput, latchSensitiveInput } from './sensitive-input';
import { latchSensitiveReplacements } from './sensitive-replacement';

// #773: a "show password" toggle implemented by REPLACING the input (conditional rendering with different keys, cloneNode,
// outerHTML) produces a fresh `type=text` element the identity-keyed latch never saw. When a secret field is removed and a
// new input appears in the same mutation batch, the new one inherits the latch (fail closed).

type Attrs = Record<string, string>;
interface Fake {
  localName: string;
  type: string;
  attrs: Attrs;
  inner: Fake[];
  matches(selector: string): boolean;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): Fake[];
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
  localName,
  type: attrs.type ?? '',
  attrs,
  inner,
  matches: (selector) => evaluate(attrs, selector),
  getAttribute: (name) => attrs[name] ?? null,
  querySelectorAll: () => {
    const out: Fake[] = [];
    const walk = (n: Fake) => {
      for (const c of n.inner) {
        if (c.localName === 'input') out.push(c);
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

  it('a wrapper with two unrelated inputs: neither is guessed at', () => {
    const parent = div();
    const a = input({ type: 'text', name: 'first' });
    const b = input({ type: 'text', name: 'last' });
    latchSensitiveReplacements([removal(parent, secret()), addition(parent, div(a, b))]);
    expect(isLatchedSensitiveInput(a)).toBe(false);
    expect(isLatchedSensitiveInput(b)).toBe(false);
  });

  it('a wrapper with two inputs: the one matching the removed secret is latched', () => {
    const parent = div();
    const a = input({ type: 'text', name: 'first' });
    const b = input({ type: 'text', id: 'pw' });
    latchSensitiveReplacements([
      removal(parent, input({ type: 'password', id: 'pw' })),
      addition(parent, div(a, b)),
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
  it('only the inputs it newly latched: a live-sensitive or already latched one is not reported', () => {
    const parent = div();
    const live = input({ type: 'password' });
    const already = input({ type: 'text' });
    latchSensitiveInput(already);
    const fresh = input({ type: 'text' });
    const out = latchSensitiveReplacements([
      removal(parent, secret()),
      addition(parent, live, already, fresh),
    ]);
    expect(out).toEqual([fresh]);
    expect(isSensitiveInput(live)).toBe(true);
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
