// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { describeTarget } from './input-source';
import { drainSensitiveTypeFlips, watchSensitiveTypeFlips } from './sensitive-latch-watch';

// The show-password latch against a REAL DOM and a REAL MutationObserver (the unit tests inject fakes).
const MASK = '[data-bugsee-hidden]';
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const field = (html: string): HTMLInputElement => {
  document.body.innerHTML = html;
  return document.querySelector('input') as HTMLInputElement;
};

let release: (() => void) | undefined;
afterEach(() => {
  release?.();
  release = undefined;
  document.body.innerHTML = '';
});

describe('describeTarget over a revealed field (real DOM)', () => {
  it('stays masked after password -> text, learned only from the mutation record', async () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="password" id="pw" aria-label="Password">');
    el.type = 'text'; // nothing has described it yet: only the observer can know
    await settle();
    expect(describeTarget(el, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('learns a same-task flip through the drain in describeTarget', () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="tel" id="phone">');
    el.type = 'text';
    expect(describeTarget(el, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('`.bugsee-show` releases the latch and removing it re-secures the field', async () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="password" id="pw">');
    el.type = 'text';
    await settle();
    el.classList.add('bugsee-show');
    expect(describeTarget(el, MASK)).toMatchObject({ tag: 'input', id: 'pw' });
    expect(describeTarget(el, MASK).masked).toBeUndefined();
    el.classList.remove('bugsee-show');
    expect(describeTarget(el, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('`.bugsee-show` does not release a field that is a password right now', () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="password" class="bugsee-show" id="pw">');
    expect(describeTarget(el, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('survives text -> password -> text', async () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="text" id="x">');
    expect(describeTarget(el, MASK).masked).toBeUndefined();
    el.type = 'password';
    el.type = 'text';
    await settle();
    expect(describeTarget(el, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('survives a detach and re-insert of the same element', async () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="password" id="pw">');
    el.type = 'text';
    await settle();
    el.remove();
    document.body.append(el);
    expect(describeTarget(el, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('a field that was never sensitive stays described, and a flip between benign types latches nothing', async () => {
    release = watchSensitiveTypeFlips();
    const el = field('<input type="search" id="q">');
    el.type = 'text';
    await settle();
    drainSensitiveTypeFlips();
    expect(describeTarget(el, MASK)).toMatchObject({ tag: 'input', id: 'q', type: 'text' });
  });
});
