import type { eventWithTime } from '@bugsee/rrweb';
import { describe, expect, it, vi } from 'vitest';
import { createIframeGuard } from './iframe-guard';
import { resolveReplayMaskingOptions } from './masking';

// Node shapes as the recorder emits them. Types: 0 document, 2 element, 3 text.
let nextId = 1;
const text = (value: string) => ({ type: 3, textContent: value, id: nextId++ });
const el = (tagName: string, attributes: Record<string, unknown>, childNodes: unknown[] = []) => ({
  type: 2,
  tagName,
  attributes,
  childNodes,
  id: nextId++,
});
const doc = (childNodes: unknown[]) => ({ type: 0, childNodes, id: nextId++ });

const snapshot = (node: unknown) =>
  ({
    type: 2,
    timestamp: 1,
    data: { node, initialOffset: { top: 0, left: 0 } },
  }) as unknown as eventWithTime;
const incremental = (data: Record<string, unknown>) =>
  ({ type: 3, timestamp: 2, data }) as unknown as eventWithTime;
const mutation = (
  m: Partial<Record<'adds' | 'texts' | 'attributes' | 'removes', unknown[]>> & {
    isAttachIframe?: boolean;
  },
) => incremental({ source: 0, adds: [], texts: [], attributes: [], removes: [], ...m });

const attach = (frameId: number, inner: unknown) =>
  mutation({
    isAttachIframe: true,
    adds: [{ parentId: frameId, nextId: null, node: doc([inner]) }],
  });
const classChange = (id: number, value: string | null) =>
  mutation({ attributes: [{ id, attributes: { class: value } }] });

const SOURCE = {
  Mutation: 0,
  MouseMove: 1,
  MouseInteraction: 2,
  Scroll: 3,
  Input: 5,
  TouchMove: 6,
  MediaInteraction: 7,
  StyleSheetRule: 8,
  Selection: 14,
  AdoptedStyleSheet: 15,
  StyleDeclaration: 13,
  Drag: 12,
} as const;

const make = (overrides: Partial<Parameters<typeof createIframeGuard>[0]> = {}) => {
  const onViolation = vi.fn();
  const guard = createIframeGuard({
    blockSelector: 'img,iframe',
    unblockSelector: '.bugsee-show',
    blockClass: 'rr-block',
    onViolation,
    ...overrides,
  });
  return { guard, onViolation };
};

const SECRET = 'GUARD-SECRET';
// U+00A0 is not CSS whitespace: in a selector it is a name character (JS `\s` would call it whitespace)
const NBSP = String.fromCharCode(0xa0);

describe('iframe guard: a blocked iframe is a placeholder, whatever the recorder emitted', () => {
  it('passes events that have nothing to do with iframes through untouched (same object)', () => {
    const { guard, onViolation } = make();
    const events = [
      snapshot(doc([el('html', {}, [el('body', {}, [el('p', {}, [text('hello')])])])])),
      mutation({ adds: [{ parentId: 1, nextId: null, node: el('p', {}, [text('x')]) }] }),
      incremental({ source: SOURCE.Input, id: 3, text: 'x', isChecked: false }),
      incremental({ source: SOURCE.Scroll, id: 3, x: 0, y: 1 }),
      incremental({ source: SOURCE.MouseMove, positions: [{ x: 1, y: 1, id: 3, timeOffset: 0 }] }),
    ];
    for (const e of events) expect(guard(e)).toBe(e);
    expect(onViolation).not.toHaveBeenCalled();
  });

  it('control: an iframe that is not blocked keeps its attached document and its live events', () => {
    const { guard, onViolation } = make({ blockSelector: 'img' }); // iframes are not blocked here
    const frame = el('iframe', { id: 'f' });
    expect(guard(snapshot(doc([frame])))).toBeDefined();
    const attach = mutation({
      isAttachIframe: true,
      adds: [{ parentId: frame.id, nextId: null, node: doc([text(SECRET)]) }],
    });
    expect(guard(attach)).toBe(attach);
    const t = text('later');
    const live = mutation({ texts: [{ id: t.id, value: SECRET }] });
    expect(guard(live)).toBe(live);
    expect(onViolation).not.toHaveBeenCalled();
  });

  it('strips children a blocked placeholder iframe carries in a full snapshot, and reports once', () => {
    const { guard, onViolation } = make();
    const inner = el('p', {}, [text(SECRET)]);
    const frame = el('iframe', { class: 'x', rr_width: '10px', rr_height: '5px' }, [doc([inner])]);
    const out = guard(snapshot(doc([el('body', {}, [frame])])))!;
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(frame.childNodes).toEqual([]);
    expect(onViolation).toHaveBeenCalledTimes(1);
    expect(String(onViolation.mock.calls[0]?.[0])).toMatch(/blocked iframe/);
    // further events of that content are dropped
    const t = guard(mutation({ texts: [{ id: inner.id, value: SECRET }] }));
    expect(t).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1); // once per guard
  });

  it('decides by the block rules when the recorder forgot the placeholder marker (the fork regression case)', () => {
    const { guard, onViolation } = make();
    const frame = el('iframe', { id: 'plain' }, [doc([text(SECRET)])]);
    guard(snapshot(doc([frame])));
    expect(frame.childNodes).toEqual([]);
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('honours blockClass and unblockSelector', () => {
    const { guard } = make({ blockSelector: '' });
    const byClass = el('iframe', { class: 'a rr-block b' }, [text(SECRET)]);
    const open = el('iframe', { class: 'bugsee-show' }, [text('ok')]);
    guard(snapshot(doc([byClass, open])));
    expect(byClass.childNodes).toEqual([]);
    expect(open.childNodes).toHaveLength(1);

    const { guard: g2 } = make();
    const shown = el('iframe', { class: 'bugsee-show' }, [text('visible')]);
    g2(snapshot(doc([shown])));
    expect(shown.childNodes).toHaveLength(1); // unblockSelector beats the iframe block selector
  });

  describe('a contextual unblockSelector cannot be evaluated on a detached copy: the recorder is trusted', () => {
    const contextual = [
      '#trusted iframe',
      '.x > iframe',
      '.x + iframe',
      '.x ~ iframe',
      '.x>iframe',
      '.x+iframe',
      '.x~iframe',
      'iframe:first-child',
      'iframe:nth-child(2)',
      'body iframe',
      '.bugsee-show, #trusted iframe',
      'iframe:not([data-a="b c"]):last-child',
      "iframe[data-x=']a b']:first-child",
    ];
    for (const unblockSelector of contextual) {
      it(`keeps an unmarked iframe recorded: ${unblockSelector}`, () => {
        const { guard, onViolation } = make({ unblockSelector });
        const frame = el('iframe', { src: '/same.html' }, [text('ok')]);
        guard(snapshot(doc([frame])));
        expect(frame.childNodes).toHaveLength(1);
        const added = el('iframe', { src: '/b.html' });
        guard(mutation({ adds: [{ parentId: 1, nextId: null, node: added }] }));
        const kept = guard(attach(added.id, text('inner')));
        expect(kept).toBeDefined();
        expect(onViolation).not.toHaveBeenCalled();
      });
    }

    it('still blocks an iframe the recorder marked as a placeholder', () => {
      const { guard, onViolation } = make({ unblockSelector: '#trusted iframe' });
      const frame = el('iframe', { rr_width: '10px', rr_height: '10px' }, [text(SECRET)]);
      guard(snapshot(doc([frame])));
      expect(frame.childNodes).toEqual([]);
      expect(onViolation).toHaveBeenCalledTimes(1);
      expect(guard(attach(frame.id, text(SECRET)))).toBeUndefined();
    });

    it('a value selector stays fail-closed: no unblock match, the block rules apply', () => {
      for (const unblockSelector of [
        '.bugsee-show',
        'iframe[data-embed="x y"]',
        'iframe[data-x="]a b"]',
        "iframe[data-x=']a b']",
        '.bugsee-show, iframe.x',
        `.a${NBSP}b`,
        `.a\\${NBSP}b`,
        `.a\\31${NBSP}b`,
        '.md\\:embed',
        '#a\\ b',
        '.\\31 0',
        'iframe[data-a~="b"]',
        '',
      ]) {
        const { guard } = make({ unblockSelector });
        const frame = el('iframe', { src: '/same.html' }, [text(SECRET)]);
        guard(snapshot(doc([frame])));
        expect(frame.childNodes).toEqual([]);
      }
    });

    it('an iframe that becomes marked after being recorded is closed', () => {
      const { guard } = make({ unblockSelector: '#trusted iframe' });
      const frame = el('iframe', { src: '/x' });
      guard(snapshot(doc([frame])));
      expect(guard(attach(frame.id, text('a')))).toBeDefined();
      guard(mutation({ attributes: [{ id: frame.id, attributes: { rr_width: '5px' } }] }));
      expect(guard(attach(frame.id, text(SECRET)))).toBeUndefined();
    });
  });

  it('a regexless/odd blockClass option is fine (no blockClass: only the selectors decide)', () => {
    const { guard } = make({ blockClass: undefined, blockSelector: '' });
    const frame = el('iframe', { class: 'rr-block' }, [text('kept')]);
    guard(snapshot(doc([frame])));
    expect(frame.childNodes).toHaveLength(1);
  });

  it('fails closed on a selector that cannot be evaluated', () => {
    const { guard } = make({ blockSelector: ':::bad(' });
    const frame = el('iframe', {}, [text(SECRET)]);
    guard(snapshot(doc([frame])));
    expect(frame.childNodes).toEqual([]);
  });

  it('survives attributes that cannot be set on a detached element', () => {
    const { guard } = make();
    const frame = el('iframe', { 'bad name!': 'x', class: 'ok' }, [text(SECRET)]);
    guard(snapshot(doc([frame])));
    expect(frame.childNodes).toEqual([]);
  });

  it('drops the attach mutation of a blocked iframe and everything that follows from inside it', () => {
    const { guard, onViolation } = make();
    const frame = el('iframe', { rr_width: '1px', rr_height: '1px' });
    expect(guard(snapshot(doc([frame])))).toBeDefined();
    const inner = el('p', {}, [text(SECRET)]);
    const innerDoc = doc([el('html', {}, [inner])]);
    expect(
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: frame.id, nextId: null, node: innerDoc }],
        }),
      ),
    ).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);

    const innerText = inner.childNodes[0] as { id: number };
    const dropped: eventWithTime[] = [
      mutation({ texts: [{ id: innerText.id, value: SECRET }] }),
      mutation({ attributes: [{ id: inner.id, attributes: { title: SECRET } }] }),
      mutation({ removes: [{ parentId: inner.id, id: innerText.id }] }),
      mutation({ removes: [{ parentId: innerDoc.id, id: inner.id }] }),
      mutation({ adds: [{ parentId: inner.id, nextId: null, node: el('b', {}, [text(SECRET)]) }] }),
      incremental({ source: SOURCE.Input, id: inner.id, text: SECRET, isChecked: false }),
      incremental({ source: SOURCE.Scroll, id: inner.id, x: 1, y: 1 }),
      incremental({ source: SOURCE.MouseInteraction, type: 2, id: inner.id, x: 1, y: 1 }),
      incremental({ source: SOURCE.MediaInteraction, type: 0, id: inner.id }),
      incremental({ source: SOURCE.StyleSheetRule, id: inner.id, adds: [{ rule: SECRET }] }),
      incremental({
        source: SOURCE.StyleDeclaration,
        id: inner.id,
        set: { property: 'x', value: SECRET },
      }),
      incremental({ source: SOURCE.AdoptedStyleSheet, id: inner.id, styles: [], styleIds: [] }),
      incremental({
        source: SOURCE.MouseMove,
        positions: [{ x: 1, y: 1, id: inner.id, timeOffset: 0 }],
      }),
      incremental({
        source: SOURCE.TouchMove,
        positions: [{ x: 1, y: 1, id: innerDoc.id, timeOffset: 0 }],
      }),
      incremental({
        source: SOURCE.Drag,
        positions: [{ x: 1, y: 1, id: inner.id, timeOffset: 0 }],
      }),
      incremental({
        source: SOURCE.Selection,
        ranges: [{ start: inner.id, startOffset: 0, end: inner.id, endOffset: 1 }],
      }),
    ];
    for (const e of dropped) expect(guard(e)).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('keeps the unaffected parts of a mutation that also touches blocked content', () => {
    const { guard } = make();
    const frame = el('iframe', { rr_width: '1px', rr_height: '1px' });
    const outside = text('outside');
    guard(snapshot(doc([frame, outside])));
    const inner = text(SECRET);
    guard(
      mutation({
        isAttachIframe: true,
        adds: [{ parentId: frame.id, nextId: null, node: doc([inner]) }],
      }),
    );
    const mixed = mutation({
      texts: [
        { id: inner.id, value: SECRET },
        { id: outside.id, value: 'new outside' },
      ],
      attributes: [
        { id: inner.id, attributes: { a: SECRET } },
        { id: outside.id, attributes: { b: '1' } },
      ],
      removes: [
        { parentId: 1, id: inner.id },
        { parentId: 1, id: 99 },
      ],
      adds: [{ parentId: 1, nextId: null, node: el('p', {}, [text('fine')]) }],
    });
    const out = guard(mixed)!;
    const data = (out as unknown as { data: Record<string, unknown[]> }).data;
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(data.texts).toHaveLength(1);
    expect(data.attributes).toHaveLength(1);
    expect(data.removes).toHaveLength(1);
    expect(data.adds).toHaveLength(1);
  });

  it('filters tainted positions out of a mixed pointer event and drops mixed selections only when tainted', () => {
    const { guard } = make();
    const frame = el('iframe', { rr_width: '1px', rr_height: '1px' });
    const ok = el('p', {});
    guard(snapshot(doc([frame, ok])));
    const inner = text(SECRET);
    guard(
      mutation({
        isAttachIframe: true,
        adds: [{ parentId: frame.id, nextId: null, node: doc([inner]) }],
      }),
    );
    const move = guard(
      incremental({
        source: SOURCE.MouseMove,
        positions: [
          { x: 1, y: 1, id: inner.id, timeOffset: 0 },
          { x: 2, y: 2, id: ok.id, timeOffset: 1 },
        ],
      }),
    )!;
    expect((move as unknown as { data: { positions: unknown[] } }).data.positions).toHaveLength(1);
    const sel = incremental({
      source: SOURCE.Selection,
      ranges: [{ start: ok.id, startOffset: 0, end: ok.id, endOffset: 1 }],
    });
    expect(guard(sel)).toBe(sel);
    // an event of a source that carries no id, and a custom/meta event, pass
    const font = incremental({ source: 10, family: 'x' });
    expect(guard(font)).toBe(font);
    const custom = {
      type: 5,
      timestamp: 1,
      data: { tag: 't', payload: {} },
    } as unknown as eventWithTime;
    expect(guard(custom)).toBe(custom);
  });

  it('passes the rrweb 2.2.0 annotation (8) and asset (7) events through unchanged, whatever ids they mention', () => {
    const { guard, onViolation } = make();
    const inner = el('p', {});
    const frame = el('iframe', { class: 'rr-block' }, [doc([inner])]);
    guard(snapshot(doc([el('body', {}, [frame])])));
    expect(onViolation).toHaveBeenCalledTimes(1); // the snapshot's stripped content (the once-per-session report)
    const shapes = [
      { annotationData: { type: 'caption', text: 'marker' } },
      { url: 'asset://x', payload: 'p' },
      // not rrweb's real shapes: id fields and an incremental `source` that would route them through the
      // tainted-id / mutation checks if the guard stopped treating types 7 and 8 as node-less
      { id: inner.id, source: SOURCE.Mutation },
      { id: inner.id, source: SOURCE.Scroll },
    ];
    for (const type of [8, 7]) {
      for (const data of shapes) {
        const e = { type, timestamp: 3, data } as unknown as eventWithTime;
        expect(guard(e)).toBe(e); // the report latch is spent, so identity is the assertion that matters
      }
    }
  });

  it('scans nodes added while recording: an added blocked iframe is stripped, its later attach dropped', () => {
    const { guard, onViolation } = make();
    guard(snapshot(doc([el('body', {})])));
    const inner = text(SECRET);
    const added = el('iframe', { rr_width: '1px', rr_height: '1px' }, [doc([inner])]);
    const out = guard(
      mutation({ adds: [{ parentId: 1, nextId: null, node: el('div', {}, [added]) }] }),
    )!;
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(onViolation).toHaveBeenCalledTimes(1);
    expect(guard(mutation({ texts: [{ id: inner.id, value: SECRET }] }))).toBeUndefined();
    // an add that is ONLY blocked content (nothing else in the event) drops the whole event
    expect(
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: added.id, nextId: null, node: doc([text(SECRET)]) }],
        }),
      ),
    ).toBeUndefined();
  });

  it('a new full snapshot starts from a clean slate (ids of a released iframe are forgotten)', () => {
    const { guard } = make();
    const frame = el('iframe', { rr_width: '1px', rr_height: '1px' });
    guard(snapshot(doc([frame])));
    const inner = text(SECRET);
    guard(
      mutation({
        isAttachIframe: true,
        adds: [{ parentId: frame.id, nextId: null, node: doc([inner]) }],
      }),
    );
    expect(guard(mutation({ texts: [{ id: inner.id, value: 'x' }] }))).toBeUndefined();
    guard(snapshot(doc([text('fresh')])));
    const reused = mutation({ texts: [{ id: inner.id, value: 'x' }] });
    expect(guard(reused)).toBe(reused);
  });

  it('drops events whose shape it cannot read (fail closed), and says so once', () => {
    const { guard, onViolation } = make();
    const malformed = [
      { type: 2 },
      { type: 2, data: null },
      { type: 2, data: {} },
      { type: 3, data: null },
      { type: 3, data: { source: 0 } },
      { type: 3, data: { source: 0, adds: {}, texts: [], attributes: [], removes: [] } },
      { type: 3, data: { source: 0, adds: [], texts: 1, attributes: [], removes: [] } },
      { type: 3, data: { source: 0, adds: [], texts: [], attributes: null, removes: [] } },
      { type: 3, data: { source: 0, adds: [], texts: [], attributes: [], removes: 'x' } },
      { type: 3, data: { source: 1 } },
      { type: 3, data: { source: 6, positions: {} } },
      { type: 3, data: { source: 14 } },
      { type: 3, data: { source: 3, x: 1 } },
      { type: 3, data: { source: 5, id: '7' } },
    ].map((e) => e as unknown as eventWithTime);
    for (const e of malformed) expect(guard(e)).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('lets events that have nothing to do with nodes through (meta, custom, font, log, viewport, custom elements)', () => {
    const { guard, onViolation } = make();
    const fine = [
      { type: 4, data: { href: 'x', width: 1, height: 1 } },
      { type: 5, data: { tag: 't', payload: {} } },
      { type: 3, data: { source: 4, width: 1, height: 1 } },
      { type: 3, data: { source: 10, family: 'f' } },
      { type: 3, data: { source: 11, level: 'log' } },
      { type: 3, data: { source: 16, define: { name: 'x-y' } } },
    ].map((e) => e as unknown as eventWithTime);
    for (const e of fine) expect(guard(e)).toBe(e);
    expect(onViolation).not.toHaveBeenCalled();
  });

  it('drops the event and reports when the guard itself fails (fail closed)', () => {
    const { guard, onViolation } = make();
    const boom = {
      type: 2,
      data: {
        get node(): never {
          throw new Error('boom');
        },
      },
    } as unknown as eventWithTime;
    expect(guard(boom)).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
    expect(String(onViolation.mock.calls[0]?.[0])).toMatch(/guard failed/);
  });

  it('a throwing onViolation sink never reaches the recorder', () => {
    const { guard } = make({
      onViolation: () => {
        throw new Error('sink');
      },
    });
    const frame = el('iframe', { rr_width: '1px' }, [text(SECRET)]);
    expect(() => guard(snapshot(doc([frame])))).not.toThrow();
  });

  it('trusts the recorder placeholder marker whichever dimension it carries, even when no rule matches', () => {
    for (const marker of [{ rr_width: '1px' }, { rr_height: '1px' }]) {
      const { guard } = make({ blockSelector: '', blockClass: undefined });
      const frame = el('iframe', marker, [text(SECRET)]);
      guard(snapshot(doc([frame])));
      expect(frame.childNodes).toEqual([]);
    }
  });

  it('drops a removal by its parent alone, and a selection by either end', () => {
    const { guard } = make();
    const frame = el('iframe', { rr_width: '1px' });
    guard(snapshot(doc([frame])));
    const inner = el('p', {});
    const other = el('p', {});
    guard(
      mutation({
        isAttachIframe: true,
        adds: [{ parentId: frame.id, nextId: null, node: doc([inner]) }],
      }),
    );
    expect(guard(mutation({ removes: [{ parentId: inner.id, id: 9999 }] }))).toBeUndefined();
    for (const range of [
      { start: inner.id, startOffset: 0, end: other.id, endOffset: 1 },
      { start: other.id, startOffset: 0, end: inner.id, endOffset: 1 },
    ]) {
      expect(guard(incremental({ source: SOURCE.Selection, ranges: [range] }))).toBeUndefined();
    }
  });

  describe('an iframe that becomes blocked after it was recorded', () => {
    it('is reclassified by an attribute mutation: its content, and the content of nested iframes, is dropped from then on', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', { id: 'f' });
      guard(snapshot(doc([frame])));
      const inner = el('p', {}, [text('seen while allowed')]);
      const nested = el('iframe', {});
      const innerDoc = el('div', {}, [inner, nested]);
      const a = attach(frame.id, innerDoc);
      expect(guard(a)).toBe(a); // allowed so far
      const deep = el('p', {}, [text(SECRET)]);
      const deepAttach = attach(nested.id, deep);
      expect(guard(deepAttach)).toBe(deepAttach);
      const late = el('b', {}, [text('added later')]);
      const lateAdd = mutation({ adds: [{ parentId: inner.id, nextId: null, node: late }] });
      expect(guard(lateAdd)).toBe(lateAdd);
      expect(onViolation).not.toHaveBeenCalled();

      // the class change itself is the iframe's own attribute and passes; the content it hides is gone from now on
      const change = classChange(frame.id, 'private');
      expect(guard(change)).toBe(change);
      expect(onViolation).not.toHaveBeenCalled(); // an app blocking an iframe is not a violation by itself
      for (const id of [inner.id, late.id, deep.id, (inner.childNodes[0] as { id: number }).id]) {
        expect(guard(mutation({ texts: [{ id, value: SECRET }] }))).toBeUndefined();
      }
      expect(
        guard(incremental({ source: SOURCE.Input, id: deep.id, text: SECRET, isChecked: false })),
      ).toBeUndefined();
      // a later attach under the now blocked iframe is dropped too
      expect(onViolation).toHaveBeenCalledTimes(1); // reported when something still came out of it
      expect(guard(attach(frame.id, el('p', {}, [text(SECRET)])))).toBeUndefined();
    });

    it('stays recorded when a class change does not block it, and when attributes are removed', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', { class: 'private-ish' });
      guard(snapshot(doc([frame])));
      const inner = el('p', {}, [text('ok')]);
      guard(attach(frame.id, inner));
      for (const value of ['other', null]) {
        guard(classChange(frame.id, value));
        const t = mutation({
          texts: [{ id: (inner.childNodes[0] as { id: number }).id, value: 'x' }],
        });
        expect(guard(t)).toBe(t);
      }
      expect(onViolation).not.toHaveBeenCalled();
    });

    it('classifies by the merged attributes: an existing attribute survives, the unblock rule wins once added', () => {
      const { guard } = make({ blockSelector: 'iframe.private', unblockSelector: '.bugsee-show' });
      const frame = el('iframe', { class: 'x' });
      guard(snapshot(doc([frame])));
      const inner = text('x');
      guard(attach(frame.id, inner));
      const ping = () => mutation({ texts: [{ id: inner.id, value: 'y' }] });
      // 'private' is added next to an unblocking class: the unblock rule wins, the content stays recorded
      const both = ping();
      guard(classChange(frame.id, 'private bugsee-show'));
      expect(guard(both)).toBe(both);
      // merging a data attribute keeps the class that is already there
      guard(mutation({ attributes: [{ id: frame.id, attributes: { 'data-a': '1' } }] }));
      const still = ping();
      expect(guard(still)).toBe(still);
      // without the unblocking class the same attributes block it, and it stays blocked
      guard(classChange(frame.id, 'private'));
      expect(guard(ping())).toBeUndefined();
      guard(classChange(frame.id, 'x'));
      expect(guard(ping())).toBeUndefined();
    });

    it('a placeholder marker added later blocks it', () => {
      const { guard } = make({ blockSelector: '' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = el('p', {}, [text(SECRET)]);
      guard(attach(frame.id, inner));
      guard(mutation({ attributes: [{ id: frame.id, attributes: { rr_width: '1px' } }] }));
      expect(
        guard(mutation({ attributes: [{ id: inner.id, attributes: { a: SECRET } }] })),
      ).toBeUndefined();
    });

    it('only taints the content of the iframe that became blocked, not of the open iframes next to it', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const a = el('iframe', {});
      const b = el('iframe', {});
      guard(snapshot(doc([a, b])));
      const inA = text('a');
      const inB = text('b');
      guard(attach(a.id, inA));
      guard(attach(b.id, inB));
      guard(classChange(a.id, 'private'));
      expect(guard(mutation({ texts: [{ id: inA.id, value: 'x' }] }))).toBeUndefined();
      const ok = mutation({ texts: [{ id: inB.id, value: 'x' }] });
      expect(guard(ok)).toBe(ok);
    });

    it('a removed attribute is really removed before the rules are evaluated', () => {
      const { guard } = make({ blockSelector: 'iframe', unblockSelector: '[data-open]' });
      const frame = el('iframe', { 'data-open': '1' });
      guard(snapshot(doc([frame])));
      const inner = text('x');
      guard(attach(frame.id, inner));
      guard(mutation({ attributes: [{ id: frame.id, attributes: { 'data-open': null } }] }));
      expect(guard(mutation({ texts: [{ id: inner.id, value: 'y' }] }))).toBeUndefined();
    });

    it('successive attribute mutations accumulate', () => {
      const { guard } = make({ blockSelector: 'iframe[data-p][data-q]' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = text('x');
      guard(attach(frame.id, inner));
      guard(mutation({ attributes: [{ id: frame.id, attributes: { 'data-p': '1' } }] }));
      const still = mutation({ texts: [{ id: inner.id, value: 'y' }] });
      expect(guard(still)).toBe(still); // one of the two attributes is not enough
      guard(mutation({ attributes: [{ id: frame.id, attributes: { 'data-q': '1' } }] }));
      expect(guard(mutation({ texts: [{ id: inner.id, value: 'z' }] }))).toBeUndefined();
    });

    it('forgets the open iframes with every full snapshot', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      guard(snapshot(doc([text('fresh')]))); // the iframe is gone
      guard(classChange(frame.id, 'private'));
      expect(onViolation).not.toHaveBeenCalled();
    });

    it('drops an attach that arrives in the SAME event as the attribute change that blocks the iframe', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = text(SECRET);
      const both = mutation({
        isAttachIframe: true,
        attributes: [{ id: frame.id, attributes: { class: 'private' } }],
        adds: [{ parentId: frame.id, nextId: null, node: doc([inner]) }],
      });
      const out = guard(both)!;
      expect(JSON.stringify(out)).not.toContain(SECRET);
      expect(
        (out as unknown as { data: { adds: unknown[]; attributes: unknown[] } }).data.adds,
      ).toEqual([]);
      expect((out as unknown as { data: { attributes: unknown[] } }).data.attributes).toHaveLength(
        1,
      );
      expect(guard(mutation({ texts: [{ id: inner.id, value: 'x' }] }))).toBeUndefined();
    });

    it('forgets removed subtrees: a node removed before the iframe became blocked is not carried along', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const gone = el('p', {}, [text('gone')]);
      const kept = el('p', {}, [text('kept')]);
      const root = el('div', {}, [gone, kept]);
      guard(attach(frame.id, root));
      guard(mutation({ removes: [{ parentId: root.id, id: gone.id }] }));
      guard(classChange(frame.id, 'private'));
      expect(
        guard(mutation({ texts: [{ id: (kept.childNodes[0] as { id: number }).id, value: 'x' }] })),
      ).toBeUndefined();
      // the removed node and its child were pruned, so nothing about them is tainted
      const stale = mutation({
        texts: [{ id: (gone.childNodes[0] as { id: number }).id, value: 'x' }],
      });
      expect(guard(stale)).toBe(stale);
    });

    it('a node removed and added again in one event (a move) stays owned', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const a = el('div', {});
      const b = el('div', {});
      const moved = el('p', {}, [text('m')]);
      guard(attach(frame.id, el('div', {}, [a, b, moved])));
      guard(
        mutation({
          removes: [{ parentId: 1, id: moved.id }],
          adds: [{ parentId: b.id, nextId: null, node: moved }],
        }),
      );
      guard(classChange(frame.id, 'private'));
      expect(
        guard(
          mutation({ texts: [{ id: (moved.childNodes[0] as { id: number }).id, value: 'x' }] }),
        ),
      ).toBeUndefined();
    });

    it('forgets an open iframe that was removed from the page (and its content)', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const holder = el('div', {});
      const frame = el('iframe', {});
      holder.childNodes.push(frame);
      guard(snapshot(doc([holder])));
      guard(attach(frame.id, text('x')));
      guard(mutation({ removes: [{ parentId: holder.id, id: frame.id }] }));
      guard(classChange(frame.id, 'private'));
      expect(onViolation).not.toHaveBeenCalled();
    });

    it('holds only what the recorded iframes hold now: churn does not accumulate, a snapshot clears everything', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const root = el('div', {});
      guard(attach(frame.id, root));
      const baseline = guard.tracked();
      for (let i = 0; i < 200; i++) {
        const child = el('p', {}, [text(`n${i}`)]);
        guard(mutation({ adds: [{ parentId: root.id, nextId: null, node: child }] }));
        guard(mutation({ removes: [{ parentId: root.id, id: child.id }] }));
      }
      expect(guard.tracked()).toBe(baseline);
      guard(snapshot(doc([])));
      expect(guard.tracked()).toBe(0);
    });

    it('a node moved to another parent (an add with no removal) is no longer forgotten with its old parent', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const x = el('p', {}, [text('x')]);
      const p = el('div', {}, [x]);
      const b = el('div', {});
      guard(attach(frame.id, el('div', {}, [p, b])));
      guard(mutation({ adds: [{ parentId: b.id, nextId: null, node: { ...x, childNodes: [] } }] })); // the move
      guard(mutation({ removes: [{ parentId: 1, id: p.id }] })); // the old parent goes away
      guard(classChange(frame.id, 'private'));
      expect(guard(mutation({ texts: [{ id: x.id, value: 'secret' }] }))).toBeUndefined();
      expect(
        guard(mutation({ texts: [{ id: (x.childNodes[0] as { id: number }).id, value: 's' }] })),
      ).toBeUndefined();
    });

    it('a removal naming the wrong parent still clears the real parent', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const root = el('div', {});
      guard(attach(frame.id, root));
      const baseline = guard.tracked();
      const a = el('p', {});
      guard(mutation({ adds: [{ parentId: root.id, nextId: null, node: a }] }));
      expect(guard.tracked()).toBeGreaterThan(baseline);
      guard(mutation({ removes: [{ parentId: 424242, id: a.id }] })); // wrong parent on purpose
      expect(guard.tracked()).toBe(baseline);
    });

    it('removing one child keeps its siblings tracked until their own parent goes', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const before = guard.tracked();
      const root = el('div', {});
      const a = el('p', {});
      const b = el('p', {});
      guard(attach(frame.id, root));
      guard(
        mutation({
          adds: [
            { parentId: root.id, nextId: null, node: a },
            { parentId: root.id, nextId: null, node: b },
          ],
        }),
      );
      guard(mutation({ removes: [{ parentId: root.id, id: a.id }] }));
      guard(classChange(frame.id, 'private'));
      expect(guard(mutation({ texts: [{ id: b.id, value: 'x' }] }))).toBeUndefined();
      // the whole subtree goes with its parent, the sibling included
      guard(snapshot(doc([frame])));
      expect(guard.tracked()).toBeLessThanOrEqual(before);
    });

    it('forgetting a parent forgets all of its remaining children', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const root = el('div', {});
      const a = el('p', {});
      const b = el('p', {});
      guard(attach(frame.id, root));
      const attached = guard.tracked();
      guard(
        mutation({
          adds: [
            { parentId: root.id, nextId: null, node: a },
            { parentId: root.id, nextId: null, node: b },
          ],
        }),
      );
      guard(mutation({ removes: [{ parentId: root.id, id: a.id }] }));
      guard(mutation({ removes: [{ parentId: frame.id, id: root.id }] }));
      expect(guard.tracked()).toBe(attached - 3); // root: owner + parent + kids entry of its parent; a and b went with it
    });

    it('applies every attribute of one mutation, not just the first', () => {
      const { guard } = make({ blockSelector: 'iframe[data-p][data-q]' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = text('x');
      guard(attach(frame.id, inner));
      guard(
        mutation({ attributes: [{ id: frame.id, attributes: { 'data-p': '1', 'data-q': '1' } }] }),
      );
      expect(guard(mutation({ texts: [{ id: inner.id, value: 'y' }] }))).toBeUndefined();
    });

    it('removing a container of an open iframe forgets the iframe and everything attached under it', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      const inner = el('div', {}, [frame]);
      const sibling = el('p', {}, [text('s')]);
      const wrap = el('div', {}, [inner, sibling]); // the open iframe is NOT the last child on its way up
      const outer = el('div', {}, [wrap]);
      const page = doc([outer]);
      guard(snapshot(page));
      guard(attach(frame.id, el('div', {}, [text('attached')])));
      expect(guard.tracked()).toBeGreaterThan(0);
      guard(mutation({ removes: [{ parentId: page.id, id: outer.id }] }));
      expect(guard.tracked()).toBe(0);
      guard(classChange(frame.id, 'private')); // the iframe is gone: nothing to reclassify
      expect(onViolation).not.toHaveBeenCalled();
    });

    it('does not link nodes that have no open iframe below them', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      guard(snapshot(doc([el('div', {}, [el('p', {}, [text('plain')])])])));
      expect(guard.tracked()).toBe(0);
      const blocked = el('iframe', { rr_width: '1px' });
      guard(snapshot(doc([el('div', {}, [blocked])])));
      expect(guard.tracked()).toBe(0); // a blocked iframe is not tracked either
    });

    it('closes iframes nested three levels deep: the whole chain is tainted', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const a = el('iframe', {});
      guard(snapshot(doc([a])));
      const b = el('iframe', {});
      guard(attach(a.id, el('div', {}, [b])));
      const c = el('iframe', {});
      guard(attach(b.id, el('div', {}, [c])));
      const deepest = text('deep');
      guard(attach(c.id, deepest));
      guard(classChange(a.id, 'private'));
      expect(guard(mutation({ texts: [{ id: deepest.id, value: 'x' }] }))).toBeUndefined();
      expect(
        guard(mutation({ attributes: [{ id: c.id, attributes: { x: '1' } }] })),
      ).toBeUndefined();
    });
  });

  describe('adopted style sheets, named by styleId', () => {
    const adopted = (id: number, styleIds: number[], styles: unknown[] = []) =>
      incremental({ source: SOURCE.AdoptedStyleSheet, id, styleIds, styles });
    const rule = (styleId: number) =>
      incremental({ source: SOURCE.StyleSheetRule, styleId, adds: [{ rule: 'a{}' }] });
    const decl = (styleId: number) =>
      incremental({ source: SOURCE.StyleDeclaration, styleId, set: { property: 'a', value: 'b' } });

    it('a sheet adopted inside a blocked iframe taints its styleId: later rule and declaration events are dropped', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', { rr_width: '1px' });
      guard(snapshot(doc([frame])));
      const inner = el('p', {});
      const innerDoc = doc([inner]);
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: frame.id, nextId: null, node: innerDoc }],
        }),
      );
      expect(
        guard(adopted(innerDoc.id, [41], [{ styleId: 41, rules: [{ rule: 'p{}', index: 0 }] }])),
      ).toBeUndefined();
      expect(guard(rule(41))).toBeUndefined();
      expect(guard(decl(41))).toBeUndefined();
      const other = rule(42);
      expect(guard(other)).toBe(other);
    });

    it('a sheet adopted while the iframe was open is tainted when it becomes blocked', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const innerDoc = doc([el('p', {})]);
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: frame.id, nextId: null, node: innerDoc }],
        }),
      );
      const ev = adopted(innerDoc.id, [51], [{ styleId: 51, rules: [] }]);
      expect(guard(ev)).toBe(ev);
      const ok = rule(51);
      expect(guard(ok)).toBe(ok);
      guard(classChange(frame.id, 'private'));
      expect(guard(rule(51))).toBeUndefined();
      expect(guard(decl(51))).toBeUndefined();
      expect(guard(adopted(innerDoc.id, [52]))).toBeUndefined();
      expect(guard(rule(52))).toBeUndefined(); // tainted by the dropped event that named it
    });

    it('a sheet of the top document, and rule events that name a node id, are untouched', () => {
      const { guard } = make();
      const top = doc([]);
      guard(snapshot(top));
      const a = adopted(top.id, [61], [{ styleId: 61, rules: [] }]);
      expect(guard(a)).toBe(a);
      const r = rule(61);
      expect(guard(r)).toBe(r);
      const byNode = incremental({ source: SOURCE.StyleSheetRule, id: top.id, adds: [] });
      expect(guard(byNode)).toBe(byNode);
    });

    it('forgets sheets with every full snapshot', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const innerDoc = doc([]);
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: frame.id, nextId: null, node: innerDoc }],
        }),
      );
      guard(adopted(innerDoc.id, [71]));
      guard(classChange(frame.id, 'private'));
      expect(guard(rule(71))).toBeUndefined();
      guard(snapshot(doc([])));
      expect(guard.tracked()).toBe(0);
      const fresh = rule(71);
      expect(guard(fresh)).toBe(fresh);
    });
  });

  describe('reporting', () => {
    it('reports AFTER the content is removed: a sink that reacts (a blackout) never sees an unfiltered state', () => {
      let seenWhenReported: unknown;
      const holder: { guard?: ReturnType<typeof make>['guard'] } = {};
      const { guard } = make({
        onViolation: () => {
          // by the time the sink runs, the later event naming the removed content is already dropped
          seenWhenReported = holder.guard?.(mutation({ texts: [{ id: inner.id, value: 'x' }] }));
        },
      });
      holder.guard = guard;
      const inner = text(SECRET);
      const frame = el('iframe', { rr_width: '1px' }, [inner]);
      guard(snapshot(doc([frame])));
      expect(seenWhenReported).toBeUndefined();
    });

    it('reports a late attach to a reclassified iframe only after its content was tainted', () => {
      const states: unknown[] = [];
      const holder: { guard?: ReturnType<typeof make>['guard']; probe?: number } = {};
      const { guard } = make({
        blockSelector: 'iframe.private',
        onViolation: () => {
          states.push(
            holder.guard?.(mutation({ texts: [{ id: holder.probe as number, value: 'x' }] })),
          );
        },
      });
      holder.guard = guard;
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = text('x');
      holder.probe = inner.id;
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: frame.id, nextId: null, node: doc([inner]) }],
        }),
      );
      guard(classChange(frame.id, 'private'));
      expect(states).toEqual([]); // blocking is not reported
      guard(
        mutation({
          isAttachIframe: true,
          adds: [{ parentId: frame.id, nextId: null, node: doc([text('late')]) }],
        }),
      );
      expect(states).toEqual([undefined]);
    });

    it('text and attribute mutations from a blocked iframe are reported too, a removal of its nodes is not', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = el('p', {}, [text('x')]);
      guard(attach(frame.id, inner));
      guard(classChange(frame.id, 'private'));
      // the app tears the blocked iframe's content down: nothing to report
      guard(mutation({ removes: [{ parentId: frame.id, id: inner.id }] }));
      expect(onViolation).not.toHaveBeenCalled();
      expect(guard(mutation({ texts: [{ id: inner.id, value: 'x' }] }))).toBeUndefined();
      expect(onViolation).toHaveBeenCalledTimes(1);
    });

    it('an attribute mutation from a blocked iframe is reported as well', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const inner = el('p', {});
      guard(attach(frame.id, inner));
      guard(classChange(frame.id, 'private'));
      expect(
        guard(mutation({ attributes: [{ id: inner.id, attributes: { a: '1' } }] })),
      ).toBeUndefined();
      expect(onViolation).toHaveBeenCalledTimes(1);
    });
  });
});

describe('legitimate iframe flows are not violations (#124)', () => {
  const marker = (id: number) =>
    mutation({ attributes: [{ id, attributes: { rr_width: '10px', rr_height: '5px' } }] });

  it('a nested iframe marker after its outer frame was blocked is filtered without a report', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const outer = el('iframe', { class: 'wrap' });
    guard(snapshot(doc([outer])));
    const nested = el('iframe', {});
    guard(attach(outer.id, el('div', {}, [nested])));
    const deep = text('deep');
    guard(attach(nested.id, el('p', {}, [deep])));
    guard(classChange(outer.id, 'private'));
    expect(guard(marker(nested.id))).toBeUndefined(); // still removed
    expect(onViolation).not.toHaveBeenCalled();
    // a real leak afterwards is still reported (the false report did not use up the report)
    expect(guard(mutation({ texts: [{ id: deep.id, value: SECRET }] }))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('a marker mixed with a real attribute change from a blocked iframe still reports', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', {});
    guard(snapshot(doc([frame])));
    const inner = el('p', {});
    guard(attach(frame.id, inner));
    guard(classChange(frame.id, 'private'));
    guard(
      mutation({
        attributes: [{ id: inner.id, attributes: { rr_width: '1px', title: SECRET } }],
      }),
    );
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it("LIMIT: without the recorder's unblock signal a blocked iframe stays closed, even when it is unblocked and navigated", () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', {});
    guard(snapshot(doc([frame])));
    guard(attach(frame.id, el('p', {})));
    guard(classChange(frame.id, 'private'));
    guard(marker(frame.id));
    guard(classChange(frame.id, null)); // unblocked
    expect(onViolation).not.toHaveBeenCalled(); // neither the unblock nor the marker is the report
    // an older recorder (no signal): the guard cannot tell an own block from an ancestor's and fails closed
    expect(guard(attach(frame.id, el('p', {})))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
    expect(String(onViolation.mock.calls[0]?.[0])).toMatch(/blocked iframe/);
    const fresh = el('iframe', {});
    guard(snapshot(doc([fresh])));
    const a = attach(fresh.id, el('p', {}));
    expect(guard(a)).toBe(a);
  });

  it('an iframe inside a blocked iframe document is never reopened', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const outer = el('iframe', {});
    guard(snapshot(doc([outer])));
    const nested = el('iframe', {});
    guard(attach(outer.id, el('div', {}, [nested])));
    guard(classChange(outer.id, 'private'));
    guard(marker(nested.id));
    expect(onViolation).not.toHaveBeenCalled();
    guard(mutation({ attributes: [{ id: nested.id, attributes: { title: 'x' } }] }));
    expect(onViolation).toHaveBeenCalledTimes(1);
    expect(guard(attach(nested.id, el('p', {})))).toBeUndefined();
  });

  it('a marker-only entry on a tainted node that is not a blocked iframe is reported', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', {});
    guard(snapshot(doc([frame])));
    const inner = el('p', {});
    guard(attach(frame.id, inner));
    guard(classChange(frame.id, 'private'));
    expect(guard(marker(inner.id))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('an empty attribute entry from a blocked iframe is content, not a marker', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', {});
    guard(snapshot(doc([frame])));
    const inner = el('p', {});
    guard(attach(frame.id, inner));
    guard(classChange(frame.id, 'private'));
    guard(mutation({ attributes: [{ id: inner.id }] }));
    expect(onViolation).toHaveBeenCalledTimes(1);
  });
  it('an open iframe that is re-added blocked (a moved node) is closed: what it attached is tainted', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', {});
    guard(snapshot(doc([el('body', {}, [frame])])));
    const t = text('inside');
    guard(attach(frame.id, el('p', {}, [t])));
    const moved = { ...frame, attributes: { class: 'private' } };
    guard(mutation({ adds: [{ parentId: 1, nextId: null, node: moved }] }));
    expect(guard(mutation({ texts: [{ id: t.id, value: SECRET }] }))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });
  it('LIMIT: a blocked iframe re-added without the marker (moved into its unblock context) stays closed without the signal', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', { class: 'private' });
    guard(snapshot(doc([el('body', {}, [frame])])));
    guard(mutation({ adds: [{ parentId: 1, nextId: null, node: { ...frame, attributes: {} } }] }));
    expect(onViolation).not.toHaveBeenCalled(); // the re-add itself is silent; the attach is what is reported
    expect(guard(attach(frame.id, el('p', {})))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });
});

describe("iframe guard: the recorder's unblock signal reopens a blocked iframe (bugsee-javascript#147)", () => {
  const marker = (id: number) =>
    mutation({ attributes: [{ id, attributes: { rr_width: '1px', rr_height: '1px' } }] });
  const unmarker = (id: number) => ({ id, attributes: { rr_width: null, rr_height: null } });
  const signalled = (frameId: number, inner: unknown, entries: unknown[] = [unmarker(frameId)]) =>
    mutation({
      isAttachIframe: true,
      attributes: entries,
      adds: [{ parentId: frameId, nextId: null, node: doc([inner]) }],
    });
  /** A recorded iframe that was then blocked (class + marker), unblocked again (the recorder dropped that change). */
  const blockedFrame = (
    overrides: Parameters<typeof make>[0] = {},
    attrs: Record<string, unknown> = {},
    block: Record<string, unknown> = { class: 'private', rr_width: '1px' },
  ) => {
    const t = make(overrides);
    const frame = el('iframe', attrs);
    t.guard(snapshot(doc([frame])));
    t.guard(attach(frame.id, el('p', {})));
    t.guard(mutation({ attributes: [{ id: frame.id, attributes: block }] }));
    return { ...t, frame };
  };

  it('blocked, unblocked and navigated: the signalled attach passes and the content flows', () => {
    const { guard, onViolation, frame } = blockedFrame({ blockSelector: 'iframe.private' });
    const inner = el('p', {}, [text('hello')]);
    const event = signalled(frame.id, inner);
    expect(guard(event)).toBe(event); // untouched: the signal itself reaches the replay
    expect(onViolation).not.toHaveBeenCalled();
    const edit = mutation({
      texts: [{ id: (inner.childNodes[0] as { id: number }).id, value: 'edited' }],
    });
    expect(guard(edit)).toBe(edit);
    expect(onViolation).not.toHaveBeenCalled();
  });

  it('works under the REAL default selectors (bare `iframe` in the block selector, `.bugsee-show` unblock)', () => {
    const resolved = resolveReplayMaskingOptions({});
    // recorded because it carries `.bugsee-show`; the recorder then reports its block as the marker alone (the class
    // change that blocked it was dropped)
    const { guard, onViolation, frame } = blockedFrame(
      {
        blockSelector: resolved.blockSelector as string,
        unblockSelector: resolved.unblockSelector as string,
        blockClass: 'rr-block',
      },
      { class: 'bugsee-show' },
      { rr_width: '1px', rr_height: '1px' },
    );
    // the unblocked iframe carries no rule the detached copy could match: the signal is the authority
    const event = signalled(frame.id, el('p', {}, [text('hello')]));
    expect(guard(event)).toBe(event);
    expect(onViolation).not.toHaveBeenCalled();
    const later = attach(frame.id, el('p', {}));
    expect(guard(later)).toBe(later); // reopened: a later navigation attaches without a signal too
  });

  it('a reopened iframe that is blocked again is closed again by its marker', () => {
    const { guard, onViolation, frame } = blockedFrame({ blockSelector: 'iframe.private' });
    const inner = el('p', {}, [text('hello')]);
    guard(signalled(frame.id, inner));
    guard(marker(frame.id));
    expect(guard(attach(frame.id, el('p', {})))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('keeps a content leak from the OLD document dropped after the reopen (ids stay tainted)', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
    const frame = el('iframe', {});
    guard(snapshot(doc([frame])));
    const oldText = text('old');
    guard(attach(frame.id, el('p', {}, [oldText])));
    guard(mutation({ attributes: [{ id: frame.id, attributes: { rr_width: '1px' } }] }));
    guard(signalled(frame.id, el('p', {})));
    expect(guard(mutation({ texts: [{ id: oldText.id, value: SECRET }] }))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('keeps the attributes of an iframe that was re-added (scan stored them) instead of resetting them', () => {
    const { guard, onViolation } = make({ blockSelector: 'iframe.private[title="t"]' });
    const frame = el('iframe', { class: 'private', title: 't' });
    guard(snapshot(doc([el('body', {}, [frame])])));
    // moved into its unblock context: re-added without the class
    guard(
      mutation({
        adds: [{ parentId: 1, nextId: null, node: { ...frame, attributes: { title: 't' } } }],
      }),
    );
    expect(guard(signalled(frame.id, el('p', {})))).toBeDefined();
    expect(onViolation).not.toHaveBeenCalled();
    // the stored attributes are the re-added ones: a class change on them blocks it by the rules
    guard(classChange(frame.id, 'private'));
    expect(guard(attach(frame.id, el('p', {})))).toBeUndefined();
    expect(onViolation).toHaveBeenCalledTimes(1);
  });

  it('a reopened iframe keeps the attributes it had when it was closed: a later attribute change does not close it again', () => {
    // `iframe:not(.ok)`: the unblock is the class `ok`; the recorder reports other attribute changes (src) of the open iframe
    const { guard, onViolation, frame } = blockedFrame(
      { blockSelector: 'iframe:not(.ok)' },
      { class: 'ok' },
      { rr_width: '1px', rr_height: '1px' },
    );
    guard(signalled(frame.id, el('p', {})));
    guard(mutation({ attributes: [{ id: frame.id, attributes: { src: '/next' } }] }));
    const later = attach(frame.id, el('p', {}, [text('next page')]));
    expect(guard(later)).toBe(later);
    expect(onViolation).not.toHaveBeenCalled();
  });

  it('attribute changes that arrive while the iframe is closed are merged into what it keeps (removals included)', () => {
    // `iframe:not([data-open])`: open while it carries data-open. While closed (say by an ancestor), data-open is removed.
    const run = (change: Record<string, unknown>) => {
      const { guard, onViolation, frame } = blockedFrame(
        { blockSelector: 'iframe:not([data-open])' },
        { 'data-open': '1' },
        { rr_width: '1px', rr_height: '1px' },
      );
      guard(mutation({ attributes: [{ id: frame.id, attributes: change }] }));
      guard(signalled(frame.id, el('p', {})));
      guard(mutation({ attributes: [{ id: frame.id, attributes: { src: '/next' } }] }));
      return { later: guard(attach(frame.id, el('p', {}))), onViolation };
    };
    const kept = run({ 'data-open': '2' }); // a changed value stays unblocked
    expect(kept.later).toBeDefined();
    expect(kept.onViolation).not.toHaveBeenCalled();
    const removed = run({ 'data-open': null }); // the removal is not restored by the reopen
    expect(removed.later).toBeUndefined();
    expect(removed.onViolation).toHaveBeenCalledTimes(1);
  });

  it('the placeholder marker is not kept as an attribute of the reopened iframe', () => {
    const { guard, onViolation, frame } = blockedFrame(
      { blockSelector: 'iframe:not(.ok)' },
      { class: 'ok' },
      { rr_width: '1px', rr_height: '1px' },
    );
    guard(
      mutation({
        attributes: [{ id: frame.id, attributes: { rr_width: '2px', rr_height: '2px' } }],
      }),
    );
    guard(signalled(frame.id, el('p', {})));
    guard(mutation({ attributes: [{ id: frame.id, attributes: { src: '/next' } }] }));
    const later = attach(frame.id, el('p', {}));
    expect(guard(later)).toBe(later); // a kept marker would close it again
    expect(onViolation).not.toHaveBeenCalled();
  });

  it('keeps the same amount of state across close and reopen (nothing is left behind)', () => {
    const t = make({ blockSelector: 'iframe:not(.ok)' });
    const frame = el('iframe', { class: 'ok' });
    t.guard(snapshot(doc([frame])));
    const open = t.guard.tracked();
    t.guard(
      mutation({
        attributes: [{ id: frame.id, attributes: { rr_width: '1px', rr_height: '1px' } }],
      }),
    );
    expect(t.guard.tracked()).toBe(open); // the attributes it had are kept while it is closed
    t.guard(signalled(frame.id, el('p', {})));
    // after the reopen it holds what a never-blocked iframe with the same attach holds
    const control = make({ blockSelector: 'iframe:not(.ok)' });
    const sameFrame = el('iframe', { class: 'ok' });
    control.guard(snapshot(doc([sameFrame])));
    control.guard(attach(sameFrame.id, el('p', {})));
    expect(t.guard.tracked()).toBe(control.guard.tracked());
    t.guard(mutation({ removes: [{ parentId: 1, id: frame.id }] }));
    t.guard(snapshot(doc([])));
    expect(t.guard.tracked()).toBe(0);
  });

  it('forgets what it kept about a closed iframe when the iframe is removed or a new snapshot starts', () => {
    const closedFrame = () =>
      blockedFrame(
        { blockSelector: 'iframe:not(.ok)' },
        { class: 'ok' },
        { rr_width: '1px', rr_height: '1px' },
      );
    const removed = closedFrame();
    const kept = removed.guard.tracked();
    removed.guard(mutation({ removes: [{ parentId: 1, id: removed.frame.id }] }));
    expect(removed.guard.tracked()).toBeLessThan(kept);
    expect(removed.guard.tracked()).toBe(0);
    const fresh = closedFrame();
    fresh.guard(snapshot(doc([])));
    expect(fresh.guard.tracked()).toBe(0);
  });

  describe('what is NOT a signal', () => {
    const closed = (t: ReturnType<typeof blockedFrame>) => {
      expect(t.guard(attach(t.frame.id, el('p', {})))).toBeUndefined();
      expect(t.onViolation).toHaveBeenCalledTimes(1);
    };
    const cases: Array<[string, (frameId: number) => unknown]> = [
      [
        'only rr_height removed (rr_width kept)',
        (id) => signalled(id, el('p', {}), [{ id, attributes: { rr_height: null } }]),
      ],
      [
        'only rr_width removed (rr_height kept)',
        (id) =>
          signalled(id, el('p', {}), [{ id, attributes: { rr_width: null, rr_height: '1px' } }]),
      ],
      [
        'only rr_width missing (rr_height and another attribute removed)',
        (id) => signalled(id, el('p', {}), [{ id, attributes: { rr_height: null, title: null } }]),
      ],
      [
        'rr_width and a different attribute removed',
        (id) => signalled(id, el('p', {}), [{ id, attributes: { rr_width: null, title: null } }]),
      ],
      [
        'without isAttachIframe',
        (id) =>
          mutation({
            attributes: [unmarker(id)],
            adds: [{ parentId: id, nextId: null, node: doc([el('p', {})]) }],
          }),
      ],
      ['an unmarker alone, with no attach', (id) => mutation({ attributes: [unmarker(id)] })],
      [
        'only rr_width removed',
        (id) => signalled(id, el('p', {}), [{ id, attributes: { rr_width: null } }]),
      ],
      [
        'rr_width as a real value, rr_height null',
        (id) =>
          signalled(id, el('p', {}), [{ id, attributes: { rr_width: '1px', rr_height: null } }]),
      ],
      [
        'with a real value instead of null',
        (id) =>
          signalled(id, el('p', {}), [{ id, attributes: { rr_width: '1px', rr_height: '1px' } }]),
      ],
      [
        'with an extra attribute',
        (id) =>
          signalled(id, el('p', {}), [
            { id, attributes: { rr_width: null, rr_height: null, title: 'x' } },
          ]),
      ],
      [
        'mixed with another attribute entry',
        (id) =>
          signalled(id, el('p', {}), [unmarker(id), { id: id + 1000, attributes: { title: 'x' } }]),
      ],
      [
        'for another id than the attach parent',
        (id) => signalled(id, el('p', {}), [unmarker(id + 1000)]),
      ],
      [
        'with two adds',
        (id) =>
          mutation({
            isAttachIframe: true,
            attributes: [unmarker(id)],
            adds: [
              { parentId: id, nextId: null, node: doc([el('p', {})]) },
              { parentId: id, nextId: null, node: doc([el('p', {})]) },
            ],
          }),
      ],
      [
        'whose add is not a document',
        (id) =>
          mutation({
            isAttachIframe: true,
            attributes: [unmarker(id)],
            adds: [{ parentId: id, nextId: null, node: el('p', {}) }],
          }),
      ],
    ];
    for (const [name, build] of cases) {
      it(`${name}: the iframe stays closed`, () => {
        const t = blockedFrame({ blockSelector: 'iframe.private' });
        t.guard(build(t.frame.id) as eventWithTime);
        closed(t); // (the first report may already come from the attempt itself; there is only ever one)
      });
    }

    it('on an iframe inside a closed iframe (its id is tainted): ignored', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const outer = el('iframe', {});
      guard(snapshot(doc([outer])));
      const nested = el('iframe', {});
      guard(attach(outer.id, el('div', {}, [nested])));
      guard(mutation({ attributes: [{ id: outer.id, attributes: { class: 'private' } }] }));
      guard(marker(nested.id));
      expect(guard(signalled(nested.id, el('p', {})))).toBeUndefined();
      expect(guard(attach(nested.id, el('p', {})))).toBeUndefined();
      expect(onViolation).toHaveBeenCalled();
    });

    it('whose attributes entry is null: the attach is removed and reported as a leak, the guard does not fail', () => {
      const t = blockedFrame({ blockSelector: 'iframe.private' });
      const result = t.guard(
        signalled(t.frame.id, el('p', {}), [{ id: t.frame.id, attributes: null }]),
      );
      // the event comes back with its add stripped (the attribute entry is not the iframe's content)
      expect((result as unknown as { data: { adds: unknown[] } }).data.adds).toEqual([]);
      expect(t.onViolation).toHaveBeenCalledTimes(1);
      expect(String(t.onViolation.mock.calls[0]?.[0])).toBe(
        'Error: replay: a document was attached to a blocked iframe and was removed',
      );
    });

    it('whose attributes entry has no attributes at all: the attach is removed and reported, the guard does not fail', () => {
      const t = blockedFrame({ blockSelector: 'iframe.private' });
      const result = t.guard(signalled(t.frame.id, el('p', {}), [{ id: t.frame.id }]));
      expect((result as unknown as { data: { adds: unknown[] } }).data.adds).toEqual([]);
      expect(t.onViolation).toHaveBeenCalledTimes(1);
      expect(String(t.onViolation.mock.calls[0]?.[0])).toBe(
        'Error: replay: a document was attached to a blocked iframe and was removed',
      );
    });

    it('for another blocked iframe than the one the document attaches to: neither is reopened', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const a = el('iframe', {});
      const b = el('iframe', {});
      guard(snapshot(doc([a, b])));
      guard(attach(a.id, el('p', {})));
      guard(attach(b.id, el('p', {})));
      guard(
        mutation({
          attributes: [
            { id: a.id, attributes: { rr_width: '1px' } },
            { id: b.id, attributes: { rr_width: '1px' } },
          ],
        }),
      );
      guard(signalled(b.id, el('p', {}), [unmarker(a.id)]));
      expect(guard(attach(a.id, el('p', {})))).toBeUndefined();
      expect(guard(attach(b.id, el('p', {})))).toBeUndefined();
      expect(onViolation).toHaveBeenCalledTimes(1);
    });

    it('a nested iframe that was blocked by itself and then by its outer frame stays closed (tainted)', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const outer = el('iframe', {});
      guard(snapshot(doc([outer])));
      const nested = el('iframe', {});
      guard(attach(outer.id, el('div', {}, [nested])));
      guard(marker(nested.id)); // its own block: closed, and listed as blocked
      guard(mutation({ attributes: [{ id: outer.id, attributes: { class: 'private' } }] })); // then the outer one's
      const before = guard.tracked();
      const event = signalled(nested.id, el('p', {}));
      expect(guard(event)).toBeUndefined();
      expect(guard.tracked()).toBe(before); // nothing was registered for it
      expect(guard(attach(nested.id, el('p', {})))).toBeUndefined();
      expect(onViolation).toHaveBeenCalled();
    });

    it('for a node the guard does not hold closed: nothing is remembered', () => {
      const { guard } = make({ blockSelector: 'iframe.private' });
      guard(snapshot(doc([el('div', {})])));
      const before = guard.tracked();
      guard(signalled(777, el('p', {})));
      expect(guard.tracked()).toBe(before);
    });

    it('on an iframe that is not blocked: harmless, the iframe simply stays open', () => {
      const { guard, onViolation } = make({ blockSelector: 'iframe.private' });
      const frame = el('iframe', {});
      guard(snapshot(doc([frame])));
      const event = signalled(frame.id, el('p', {}));
      expect(guard(event)).toBe(event);
      expect(onViolation).not.toHaveBeenCalled();
    });
  });
});
