// @vitest-environment jsdom
import { latchSensitiveInput } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectSecureAreas, createObscuringSource } from './obscuring-source';
import { createShadowTracker } from './shadow-roots';

// Random changes to a page, with shadow roots, frames, a replaced body or root element and reads that throw in between:
// after every step, what the source last posted is what a full read of the page finds. The source reads no more than the
// records name while it knows of nothing, so this is what holds that shortcut to the full query. That read is told of every
// root this test made, closed ones included, not of those the source's tracker heard of.
// Also in the mix: a page that replaces `attachShadow`, wrappers latched and released by `.bugsee-show`, hosts with a root
// moved about, and nodes that took their own `querySelectorAll` away.

/** A polyfill's `attachShadow`, over the platform's own as a page that loaded before the wrapper would have saved it. One
 *  function for the whole run: the tracker wraps a bounded number of different ones. */
const polyfill = vi.hoisted(() => {
  if (typeof Element === 'undefined') {
    return undefined;
  }
  const platform = Element.prototype.attachShadow;
  return function (this: Element, init: ShadowRootInit) {
    return platform.call(this, init);
  };
});

const failing = vi.hoisted(() => {
  const state = { rect: false };
  // every element has a place of its own, so two sets are equal only if they name the same elements; before the modules
  // load, since the source takes the member as it was then
  const ids = new WeakMap<object, number>();
  let next = 1;
  if (typeof Element !== 'undefined') {
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (state.rect) {
        throw new Error('rect');
      }
      let n = ids.get(this);
      if (n === undefined) {
        n = next++;
        ids.set(this, n);
      }
      return { top: n, left: 0, bottom: n + 1, right: 1 } as DOMRect;
    };
  }
  return state;
});

const FRAMES = 'iframe, frame, object, embed';
const native = typeof Element === 'undefined' ? undefined : Element.prototype.attachShadow;

afterEach(() => {
  vi.useRealTimers();
  failing.rect = false;
  document.documentElement.replaceChildren(
    document.createElement('head'),
    document.createElement('body'),
  );
});

const randomFrom = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (Math.imul(state, 48271) >>> 0) % 2147483647;
    return state % below;
  };
};

const run = async (seed: number, steps: number) => {
  vi.useFakeTimers();
  const random = randomFrom(seed * 7919 + 1);
  const pick = <T>(list: readonly T[]): T => list[random(list.length)] as T;
  // its own per run: a root with a field in it, kept from an earlier run, would keep every later page loud
  const tracker = createShadowTracker({});
  /** Every element this run made or may change, in the page or not. */
  const made: Element[] = [];
  const roots: ShadowRoot[] = [];
  let posted: unknown[] = [];
  let failSink = false;
  let failOwner = false;
  let told = 0;
  let quietBatches = 0;
  /** `released` steps that set out from a quiet page. */
  let bareQuiet = 0;
  const source = createObscuringSource({
    document,
    shadow: tracker,
    resizeObserver: class {
      observe(): void {}
      disconnect(): void {}
    } as never,
    onChange: (areas) => {
      if (failSink) {
        failSink = false;
        throw new Error('sink');
      }
      posted = areas;
    },
    onDomChange: () => {
      told += 1;
      if (failOwner) {
        failOwner = false;
        throw new Error('owner');
      }
    },
  });
  source.start();
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(150);
  };
  const element = (depth = 0): Element => {
    const name = pick([
      'div',
      'div',
      'div',
      'span',
      'b',
      'input',
      'input',
      'style',
      'object',
      'iframe',
    ]);
    // (a frame stays rare and unloaded: nothing here is to navigate)
    const made1 = document.createElement(
      name === 'iframe' || name === 'object' ? (random(4) === 0 ? name : 'div') : name,
    );
    made.push(made1);
    if (made1.localName === 'input' && random(2) === 0) {
      made1.setAttribute('type', pick(['password', 'tel', 'text', 'hidden']));
    }
    if (random(12) === 0) {
      made1.className = 'bugsee-hide';
    }
    if (depth < 2 && made1.localName === 'div' && random(3) === 0) {
      made1.append(element(depth + 1));
    }
    return made1;
  };
  const containers = (): Array<Element | ShadowRoot> => [
    document.body,
    document.body,
    document.head,
    document.documentElement,
    ...roots,
    ...made.filter((e) => e.localName === 'div'),
  ];
  const any = (): Element | undefined => (made.length === 0 ? undefined : pick(made));
  const password = (): HTMLInputElement => {
    const field = document.createElement('input');
    field.type = 'password';
    made.push(field);
    return field;
  };
  const step = async (): Promise<string> => {
    const kind = random(21);
    const target = any();
    switch (kind) {
      case 0:
      case 1:
      case 2:
      case 3:
        pick(containers()).append(element());
        return 'add';
      case 4:
        pick(containers()).prepend(element());
        return 'prepend';
      case 5:
        target?.remove();
        return 'remove';
      case 6:
        if (target !== undefined) {
          const into = pick(containers());
          try {
            into.append(target);
          } catch {
            // into itself, or into its own shadow tree
          }
        }
        return 'move';
      case 7:
        target?.setAttribute('class', pick(['bugsee-hide', 'bugsee-show', 'theme', '']));
        return 'class';
      case 8:
        target?.setAttribute('type', pick(['password', 'text', 'tel', 'checkbox']));
        return 'type';
      case 9:
        target?.removeAttribute(pick(['class', 'type']));
        return 'unset';
      case 10:
        if (target?.localName === 'div' && target.shadowRoot === null) {
          try {
            roots.push(target.attachShadow({ mode: pick(['open', 'closed'] as const) }));
          } catch {
            // already has a closed one
          }
        }
        return 'shadow';
      case 11:
        pick(containers()).append(document.createTextNode('t'));
        return 'text';
      case 12: {
        const holder = pick(containers());
        if (holder !== document.documentElement) {
          holder.replaceChildren();
        }
        return 'empty';
      }
      case 13:
        if (random(2) === 0) {
          document.documentElement.replaceChild(document.createElement('body'), document.body);
          return 'new body';
        }
        document.documentElement.replaceChildren(
          document.createElement('head'),
          document.createElement('body'),
        );
        return 'new page';
      case 14:
        pick(containers()).append(document.createElement('i'), document.createElement('u'));
        return 'plain';
      case 16: {
        // a polyfill takes `attachShadow` over, the page goes on changing, and then a component makes a closed root
        // (no fault in this step: a batch that throws before the roots are read re-wraps nothing, on main as here)
        failSink = false;
        failOwner = false;
        failing.rect = false;
        Element.prototype.attachShadow = polyfill as typeof Element.prototype.attachShadow;
        document.body.append(document.createElement('i'));
        await settle();
        const host = document.createElement('div');
        made.push(host);
        document.body.append(host);
        const root = host.attachShadow({ mode: 'closed' });
        roots.push(root);
        root.append(password());
        return 'replaced attachShadow';
      }
      case 17: {
        const wrappers = made.filter((e) => e.localName === 'div');
        if (wrappers.length > 0) {
          latchSensitiveInput(pick(wrappers));
        }
        pick(containers()).append(document.createElement('i'));
        return 'latch a wrapper';
      }
      case 19: {
        // the page holds nothing but a plain field that a latched wrapper's opt-out keeps out; then the opt-out goes
        failSink = false;
        failOwner = false;
        failing.rect = false;
        document.documentElement.replaceChildren(
          document.createElement('head'),
          document.createElement('body'),
        );
        for (const root of roots) root.replaceChildren();
        await settle();
        const before = told;
        document.body.append(document.createElement('i'));
        await settle();
        bareQuiet += told === before ? 1 : 0;
        const holder = document.createElement('div');
        const field = document.createElement('input');
        made.push(holder, field);
        latchSensitiveInput(holder);
        holder.className = 'bugsee-show';
        holder.append(field);
        document.body.append(holder);
        await settle();
        holder.className = '';
        return 'released';
      }
      case 18: {
        const holder = document.createElement('div');
        holder.append(password());
        Object.defineProperty(holder, 'querySelectorAll', { get: () => null });
        pick(containers()).append(holder);
        return 'no query';
      }
      default:
        pick(containers()).append(element(), element());
        return 'two';
    }
  };
  const framed = (): boolean =>
    [document, ...(tracker.all() as unknown as ShadowRoot[])].some(
      (tree) => tree.querySelector(FRAMES) !== null,
    );
  /** Every root this test made whose host is in the page. */
  const known = { ...tracker, roots: () => roots.filter((root) => root.host.isConnected) };
  const log: string[] = [];
  try {
    await settle();
    let broken = false;
    for (let s = 0; s < steps; s += 1) {
      const fault = random(14);
      failSink = fault === 0;
      failOwner = fault === 1;
      failing.rect = fault === 2;
      const before = told;
      const hadFrame = framed();
      // did the step change a tree the source watches?
      let seen = 0;
      const witness = new MutationObserver((records) => {
        seen += records.length;
      });
      for (const tree of [document, ...(tracker.all() as unknown as ShadowRoot[])]) {
        witness.observe(tree, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
      const name = await step();
      const changed = seen + witness.takeRecords().length > 0;
      witness.disconnect();
      log.push(`${name}${fault < 3 ? `!${fault}` : ''}`);
      await settle();
      const threw = fault < 3;
      failSink = false;
      failOwner = false;
      failing.rect = false;
      if (told === before) {
        // (a step the observers saw nothing of proves nothing)
        quietBatches += changed ? 1 : 0;
        // the owner hears of every change while there is a frame element to read
        expect({ seed, log, told: !(hadFrame && framed() && changed) }).toMatchObject({
          told: true,
        });
      }
      if (threw || broken) {
        // a failed push is made good by the next change
        broken = threw;
        if (threw) {
          document.body.append(document.createElement('i'));
          await settle();
          broken = false;
        }
      }
      expect({ seed, log, posted }).toEqual({
        seed,
        log,
        posted: collectSecureAreas(document, {}, known),
      });
    }
  } finally {
    source.stop();
    for (const e of made) e.remove();
    Element.prototype.attachShadow = native as typeof Element.prototype.attachShadow;
  }
  return { quietBatches, bareQuiet };
};

describe('the source and a full read of the page agree after any change', () => {
  it('over random changes', async () => {
    let quiet = 0;
    let seeds = 0;
    let bare = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const ran = await run(seed, 40);
      quiet += ran.quietBatches;
      seeds += ran.quietBatches > 0 ? 1 : 0;
      bare += ran.bareQuiet;
      document.documentElement.replaceChildren(
        document.createElement('head'),
        document.createElement('body'),
      );
    }
    // the shortcut was taken, or this compared nothing with nothing
    // (measured 277, 93 of the 150 runs, and 270)
    expect(quiet).toBeGreaterThan(150);
    expect(seeds).toBeGreaterThan(60);
    expect(bare).toBeGreaterThan(200);
  }, 120_000);
});
