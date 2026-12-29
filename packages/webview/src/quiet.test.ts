// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { anyShown, mayHold, nothingIn, retouched } from './quiet';

beforeEach(() => {
  document.body.innerHTML = '';
});

const el = (html: string): Element => {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return holder.firstElementChild as Element;
};
const unreadable = new Proxy(
  {},
  {
    get: () => {
      throw new Error('revoked');
    },
  },
);

describe('mayHold', () => {
  it.each([
    '<input>',
    '<b class="bugsee-hide"></b>',
    '<iframe></iframe>',
    '<object></object>',
    '<embed>',
  ])('takes %s', (html) => {
    expect(mayHold(el(html))).toBe(true);
  });

  it('refuses another element and a text node, and takes what cannot be read', () => {
    expect(mayHold(el('<div class="hide"><input></div>'))).toBe(false);
    expect(mayHold(document.createTextNode('input'))).toBe(false);
    expect(mayHold(unreadable)).toBe(true);
  });
});

describe('retouched', () => {
  it('names an attribute record on a candidate, and nothing else', () => {
    const input = el('<input>');
    expect(retouched([{ type: 'attributes', target: el('<div></div>') }])).toBe(false);
    expect(retouched([{ type: 'childList', target: input }])).toBe(false);
    expect(
      retouched([
        { type: 'childList', target: input },
        { type: 'attributes', target: input },
      ]),
    ).toBe(true);
  });
});

describe('anyShown', () => {
  it('is true for a node in the page or one that cannot be read, false for the rest', () => {
    expect(anyShown([])).toBe(false);
    expect(anyShown([el('<input>')])).toBe(false);
    expect(anyShown([el('<input>'), document.body])).toBe(true);
    expect(anyShown([unreadable])).toBe(true);
  });
});

describe('nothingIn', () => {
  const tree = (html: string) => {
    const fragment = document.createDocumentFragment();
    fragment.append(el(html));
    return fragment;
  };
  const roots = (connected: unknown[], detached: unknown[] = []) => ({
    all: () => [...connected, ...detached],
    roots: () => connected,
  });

  it('a frame element anywhere is something', () => {
    expect(nothingIn(document, roots([]))).toBe(true);
    expect(nothingIn(document, roots([tree('<iframe></iframe>')]))).toBe(false);
    expect(nothingIn(document, roots([], [tree('<embed>')]))).toBe(false);
    document.body.append(document.createElement('object'));
    expect(nothingIn(document, roots([]))).toBe(false);
  });

  it('a field counts only in a root outside the page: the others were just collected', () => {
    document.body.append(el('<input>'));
    expect(nothingIn(document, roots([tree('<input>')]))).toBe(true);
    expect(nothingIn(document, roots([], [tree('<input>')]))).toBe(false);
  });

  it('a stand-in that cannot be asked is something', () => {
    expect(nothingIn({ querySelectorAll: () => [] }, roots([]))).toBe(false);
  });
});
