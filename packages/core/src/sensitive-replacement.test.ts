import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLatchedSensitiveInput, latchSensitiveInput } from './sensitive-input';
import {
  forgetRecentReplacements,
  latchSensitiveReplacements,
  useReplacementClock,
} from './sensitive-replacement';

// The window clock is driven by hand: `advance(ms)` moves it, nothing else does.
let tick = 0;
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
  localName: string;
  type: string;
  attrs: Attrs;
  inner: Fake[];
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
  const empties = (n: number) => Array.from({ length: n }, () => div());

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
    for (const e of burst) latchSensitiveReplacements([addition(div(), e)]);
    latchSensitiveReplacements([removal(parent, secret())]); // matches every REMEMBERED node once
    expect(isLatchedSensitiveInput(next)).toBe(true);
    // the size: the cap of 64 counts the empties only (the input holder has its own), so exactly the 64 NEWEST empties remain
    const scanned = scans.map((spy) => spy.mock.calls.length > 0);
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
    expect(scanned).not.toHaveBeenCalled(); // `empty`, the oldest, was evicted: the removal never reached it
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
    const adds = Array.from({ length: 65_600 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, empty, ...adds)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(scanned).toHaveBeenCalled(); // the older empty is still remembered (and matched): only holders were evicted
  });

  it('the remembered input-bearing adds have a far larger safety bound (65,536, oldest out), pinned exactly', () => {
    const parent = div();
    const adds = Array.from({ length: 65_600 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...adds)]); // no loss yet: only the adds remember them
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(65_536);
    expect(out).toContain(adds[64]); // the oldest kept
    expect(out).not.toContain(adds[63]); // the newest evicted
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

  it('reads performance.now, so a wall-clock step cannot move the window', () => {
    useReplacementClock(undefined); // the host clock
    const wall = vi.spyOn(Date, 'now');
    let t = 5000;
    vi.spyOn(perf(), 'now').mockImplementation(() => t);
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    wall.mockReturnValue(1); // a correction back to 1970
    t += 500;
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true); // still inside the window
    t += 1001;
    const late = input({ type: 'text' });
    latchSensitiveReplacements([addition(parent, late)]);
    expect(isLatchedSensitiveInput(late)).toBe(false); // and expired by the monotonic clock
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

  it('a page that REPLACES window.performance mid-session cannot move the window (the object is captured at load)', () => {
    useReplacementClock(undefined);
    let t = 5000;
    vi.spyOn(perf(), 'now').mockImplementation(() => t);
    const parent = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([removal(parent, secret())]);
    // the page swaps in an object whose origin is far ahead: read through the captured original it changes nothing
    vi.stubGlobal('performance', { now: () => 9_999_999 });
    t += 500;
    latchSensitiveReplacements([addition(parent, next)]);
    expect(isLatchedSensitiveInput(next)).toBe(true); // not expired by the foreign origin
  });
});
