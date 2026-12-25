import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLatchedSensitiveInput, latchSensitiveInput } from './sensitive-input';
import {
  forgetRecentReplacements,
  latchSensitiveReplacements,
  rememberedReplacementCount,
  useReplacementClock,
} from './sensitive-replacement';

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
    const adds = Array.from({ length: 9000 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, empty, ...adds)]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(scanned).toHaveBeenCalled(); // the older empty is still remembered (and matched): only holders were evicted
  });

  it('the remembered input-bearing adds have a generous bound (8192, oldest out), pinned exactly', () => {
    const parent = div();
    const adds = Array.from({ length: 8300 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...adds)]); // no loss yet: only the adds remember them
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(8192);
    expect(out).toContain(adds[108]); // the oldest kept
    expect(out).not.toContain(adds[107]); // the newest evicted
  });

  it('empties are not counted against the input-bearing bound', () => {
    const parent = div();
    const empty = empties(64);
    const adds = Array.from({ length: 8192 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(parent, ...empty, ...adds)]);
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toHaveLength(8192);
    expect(out).toContain(adds[0]); // nothing evicted: 64 empties + 8192 holders is within both bounds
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

  it('while a loss is live, an unrelated remembered add is read once, not on every call (per-call cost)', () => {
    const other = Array.from({ length: 50 }, () => input({ type: 'tel', id: `f${Math.random()}` }));
    const reads = other.map((o) => vi.spyOn(o, 'getAttribute'));
    latchSensitiveReplacements([addition(div(), ...other)]);
    latchSensitiveReplacements([removal(div(), secret())]); // a loss elsewhere: matched by key once
    for (let i = 0; i < 20; i += 1) latchSensitiveReplacements([]);
    const total = reads.reduce((n, spy) => n + spy.mock.calls.length, 0);
    expect(total).toBeLessThanOrEqual(50 * 3); // at most the three key attributes each, once
  });

  it('a key lost after an add was read still matches it (matched again only when a key is newly lost)', () => {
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
    latchSensitiveReplacements([addition(chain[6] as Fake, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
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

  it('R4c: with a crowd the pass is rate-limited, and the pass a call skipped runs by timer', () => {
    vi.useFakeTimers();
    try {
      const step = (ms: number): void => {
        for (let i = 0; i < ms; i += 1) {
          advance(1);
          vi.advanceTimersByTime(1);
        }
      };
      const next = input({ type: 'text' });
      const crowd = Array.from({ length: 320 }, () => input({ type: 'text' })); // 320 / 16 = 20 ms between passes
      latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
      latchSensitiveReplacements([addition(div(), next, ...crowd)]);
      next.attrs.id = 'pw';
      step(5);
      latchSensitiveReplacements([]); // 5 ms after the last pass: not due
      expect(isLatchedSensitiveInput(next)).toBe(false);
      step(14); // 19
      expect(isLatchedSensitiveInput(next)).toBe(false);
      step(2); // 21: the timer's pass
      expect(isLatchedSensitiveInput(next)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a call due a pass runs it itself, and the pause is capped at 200 ms however many adds', () => {
    const next = input({ type: 'text' });
    const crowd = Array.from({ length: 4000 }, () => input({ type: 'text' })); // 4000 / 16 = 250: capped
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
    latchSensitiveReplacements([addition(div(), next, ...crowd)]);
    next.attrs.id = 'pw';
    advance(199);
    latchSensitiveReplacements([]);
    expect(isLatchedSensitiveInput(next)).toBe(false);
    advance(1);
    latchSensitiveReplacements([]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a rescan timer outlived by a forgotten memory does nothing', () => {
    vi.useFakeTimers();
    try {
      const crowd = Array.from({ length: 300 }, () => input({ type: 'text' }));
      latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'pw' }))]);
      latchSensitiveReplacements([addition(div(), ...crowd)]);
      latchSensitiveReplacements([]); // skipped: a timer is set
      forgetRecentReplacements();
      vi.advanceTimersByTime(500);
      expect(rememberedReplacementCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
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
    (root as unknown as { host: unknown }).host = host;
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
    const crowd = Array.from({ length: 8192 }, () => input({ type: 'text' }));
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

  it('an unrelated remembered add is not read again by the calls that follow a loss (per-call cost)', () => {
    const other = Array.from({ length: 320 }, (_, i) => input({ type: 'tel', id: `f${i}` })); // past RESCAN_FREE: 20 ms between passes
    const reads = other.map((o) => vi.spyOn(o, 'getAttribute'));
    latchSensitiveReplacements([addition(div(), ...other)]);
    advance(100); // a rescan would be due by now, were it not for the pass the loss itself makes
    latchSensitiveReplacements([removal(div(), input({ type: 'password', id: 'zz' }))]); // read once, at the loss
    const atLoss = reads.reduce((n, spy) => n + spy.mock.calls.length, 0);
    for (let i = 0; i < 15; i += 1) {
      advance(1);
      latchSensitiveReplacements([]);
    }
    expect(reads.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(atLoss);
  });

  it('a node moved out of the lost parent without a record is still matched by where it was added', () => {
    const lost = div();
    const elsewhere = div();
    const next = under(input({ type: 'text' }), elsewhere);
    latchSensitiveReplacements([addition(lost, next)]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('a node moved INTO the lost parent without a record is matched by where it is now', () => {
    const lost = div();
    const next = input({ type: 'text' });
    latchSensitiveReplacements([addition(div(), next)]);
    under(next, lost);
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

  it.each([
    [256, false],
    [257, true],
  ])('%i distinct evicted parents: overflow is %s', (count, overflow) => {
    const lost = div();
    const bystander = input({ type: 'text' });
    lost.inner.push(bystander);
    for (let i = 0; i < count; i += 1)
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 8192 }, () => input({ type: 'text' }))),
    ]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(bystander)).toBe(overflow);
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

  it('a holder evicted at the bound leaves its parent: a secret leaving it latches everything it holds', () => {
    const parent = div();
    const next = input({ type: 'text' });
    parent.inner.push(next);
    latchSensitiveReplacements([addition(parent, next)]); // the oldest: evicted by the crowd
    const crowd = Array.from({ length: 8192 }, () => input({ type: 'text' }));
    latchSensitiveReplacements([addition(div(), ...crowd)]);
    const out = latchSensitiveReplacements([removal(parent, secret())]);
    expect(out).toContain(next);
    expect(isLatchedSensitiveInput(next)).toBe(true);
    expect(rememberedReplacementCount()).toBeGreaterThan(0);
    advance(1100);
    latchSensitiveReplacements([]);
    expect(rememberedReplacementCount()).toBe(0); // the eviction mark expired too
  });

  it('a holder evicted from a NESTED parent is found by walking up to where the secret left', () => {
    const parent = div();
    const wrapper = under(div(), parent);
    const next = under(input({ type: 'text' }), wrapper);
    wrapper.inner.push(next);
    parent.inner.push(wrapper);
    latchSensitiveReplacements([addition(wrapper, next)]);
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 8192 }, () => input({ type: 'text' }))),
    ]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(next)).toBe(true);
  });

  it('an eviction under a different parent latches nothing it should not', () => {
    const parent = div();
    const unrelated = input({ type: 'text' });
    parent.inner.push(unrelated);
    latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]); // evicted, under another parent
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 8192 }, () => input({ type: 'text' }))),
    ]);
    latchSensitiveReplacements([removal(parent, secret())]);
    expect(isLatchedSensitiveInput(unrelated)).toBe(false);
  });

  it('past 256 distinct evicted parents a loss latches what its parent holds (overflow), and the mark expires', () => {
    const lost = div();
    const bystander = input({ type: 'text' });
    lost.inner.push(bystander);
    const many = Array.from({ length: 300 }, () => input({ type: 'text' }));
    for (const one of many) latchSensitiveReplacements([addition(div(), one)]); // 300 distinct parents
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 8192 }, () => input({ type: 'text' }))),
    ]);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(bystander)).toBe(true); // over-masked, never missed
    advance(1100);
    latchSensitiveReplacements([]);
    expect(rememberedReplacementCount()).toBe(0);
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

  it('a lost parent that cannot be queried latches the unreadable node it was asked about', () => {
    const lost = div();
    const bystander = input({ type: 'text' });
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 300 }, () => input({ type: 'text' }))),
    ]);
    for (let i = 0; i < 300; i += 1)
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 8200 }, () => input({ type: 'text' }))),
    ]);
    Object.defineProperty(lost, 'querySelectorAll', {
      get() {
        throw new Error('hostile');
      },
    });
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(lost as never)).toBe(true); // nothing readable under it: it is latched itself
    expect(isLatchedSensitiveInput(bystander)).toBe(false);
  });

  it('the sweep is timed by the eviction mark alone when nothing else is left', () => {
    vi.useFakeTimers();
    try {
      latchSensitiveReplacements([
        addition(div(), ...Array.from({ length: 300 }, () => input({ type: 'text' }))),
      ]);
      for (let i = 0; i < 300; i += 1)
        latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
      latchSensitiveReplacements([
        addition(div(), ...Array.from({ length: 8200 }, () => input({ type: 'text' }))),
      ]);
      for (let i = 0; i < 1100; i += 1) {
        advance(1);
        vi.advanceTimersByTime(1);
      }
      expect(rememberedReplacementCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the sweep is timed by an eviction older than the adds that remain', () => {
    vi.useFakeTimers();
    try {
      const step = (ms: number): void => {
        for (let i = 0; i < ms; i += 1) {
          advance(1);
          vi.advanceTimersByTime(1);
        }
      };
      const crowd = Array.from({ length: 8192 }, () => input({ type: 'text' }));
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]); // 0: the sweep is set for 1050
      step(500);
      latchSensitiveReplacements([addition(div(), ...crowd)]); // 500: the first is evicted
      step(200);
      latchSensitiveReplacements([addition(div(), ...crowd)]); // 700: the crowd seen again, renewed
      step(860); // 1560: the sweep at 1050 set the next for the eviction (500) and it ran at 1550
      expect(rememberedReplacementCount()).toBe(8192);
      step(200); // 1760
      expect(rememberedReplacementCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('after the overflow, further evictions keep the mark fresh', () => {
    for (let i = 0; i < 300; i += 1)
      latchSensitiveReplacements([addition(div(), input({ type: 'text' }))]);
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 8200 }, () => input({ type: 'text' }))),
    ]);
    advance(900);
    latchSensitiveReplacements([
      addition(div(), ...Array.from({ length: 50 }, () => input({ type: 'text' }))),
    ]);
    advance(500); // 1400 after the first eviction, 500 after the last
    const lost = div();
    const bystander = input({ type: 'text' });
    lost.inner.push(bystander);
    latchSensitiveReplacements([removal(lost, secret())]);
    expect(isLatchedSensitiveInput(bystander)).toBe(true);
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
      expect(rememberedReplacementCount()).toBe(4); // the parents of 550 and 900, k1, k2
      step(45); // 1605: the parent of 550 expired at the sweep at 1600
      expect(rememberedReplacementCount()).toBe(3);
      step(50); // 1655: the key of 600 expired at the sweep at 1650
      expect(rememberedReplacementCount()).toBe(2);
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
      expect(rememberedReplacementCount()).toBe(2); // the input and the parent
      step(45); // 1605
      expect(rememberedReplacementCount()).toBe(1);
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
