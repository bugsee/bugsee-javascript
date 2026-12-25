// @vitest-environment jsdom

import { forgetRecentReplacements } from '@bugsee/core';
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
  forgetRecentReplacements(); // the cleanup below removes password fields: that must not bleed into the next test's swap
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
  it('a toggle that REPLACES the input hands the latch to the new element (#773)', async () => {
    release = watchSensitiveTypeFlips();
    field('<div id="row"><input type="password" id="pw"></div>');
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    swapped.type = 'text';
    swapped.id = 'pw';
    (row.firstElementChild as Element).remove(); // never described while it was a password
    row.append(swapped);
    await settle();
    expect(describeTarget(swapped, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('a replacement is learned the same task, through the drain in describeTarget', () => {
    release = watchSensitiveTypeFlips();
    field('<div id="row"><input type="password"></div>');
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    expect(describeTarget(swapped, MASK)).toStrictEqual({ tag: 'input', masked: true });
  });

  it('replacing a field that was never secret latches nothing', async () => {
    release = watchSensitiveTypeFlips();
    field('<div id="row"><input type="text"></div>');
    const row = document.getElementById('row') as HTMLElement;
    const swapped = document.createElement('input');
    swapped.id = 'q';
    (row.firstElementChild as Element).remove();
    row.append(swapped);
    await settle();
    expect(describeTarget(swapped, MASK)).toMatchObject({ tag: 'input', id: 'q' });
  });
});
