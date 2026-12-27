// The CSS text rrweb records outside attributes: stylesheet rule events, style declarations, adopted sheets and `<style>` text (#929).
import type { eventWithTime } from '@bugsee/rrweb';
import { describe, expect, it } from 'vitest';
import { scrubEventUrls } from './url-attributes';

const R = '%3Credacted%3E';
const URL_RULE = '.y{background:url("/u/a?key=SECRET")}';
const URL_RULE_OUT = `.y{background:url("/u/a?key=${R}")}`;
const PLAIN = '.y{color:red}';

const incremental = (data: Record<string, unknown>): eventWithTime =>
  ({ type: 3, data, timestamp: 1 }) as unknown as eventWithTime;
const scrub = (event: eventWithTime, getNode?: (id: number) => unknown): Record<string, any> =>
  scrubEventUrls(event, getNode as never) as never;
/** The one text of an `insertRule` event, scrubbed: what the string tests below go through. */
const css = (rule: string): string =>
  scrub(incremental({ source: 8, id: 1, adds: [{ rule, index: 0 }] })).data.adds[0].rule;

describe('StyleSheetRule events', () => {
  it('scrubs every inserted rule and keeps its index, nested indexes included', () => {
    const event = incremental({
      source: 8,
      id: 4,
      adds: [
        { rule: URL_RULE, index: 2 },
        { rule: PLAIN, index: [0, 1] },
      ],
    });
    const plain = (event as any).data.adds[1];
    const out = scrub(event);
    expect(out.data).toEqual({
      source: 8,
      id: 4,
      adds: [
        { rule: URL_RULE_OUT, index: 2 },
        { rule: PLAIN, index: [0, 1] },
      ],
    });
    expect(out.data.adds[1]).toBe(plain);
    expect((event as any).data.adds[0].rule).toBe(URL_RULE); // the recorder's object is not mutated
    expect(out.timestamp).toBe(1);
  });

  it.each(['replace', 'replaceSync'])('scrubs the text of %s()', (method) => {
    const out = scrub(incremental({ source: 8, styleId: 2, [method]: URL_RULE }));
    expect(out.data).toEqual({ source: 8, styleId: 2, [method]: URL_RULE_OUT });
  });

  it.each([
    ['rules with nothing to redact', { adds: [{ rule: PLAIN, index: 0 }] }],
    ['a removed rule', { removes: [{ index: 0 }] }],
    ['a replace() with nothing to redact', { replace: PLAIN }],
    ['a rule that is not a string', { adds: [{ rule: 7, index: 0 }] }],
  ])('returns the same event object for %s', (_label, data) => {
    const event = incremental({ source: 8, id: 1, ...data });
    expect(scrub(event)).toBe(event);
  });
});

describe('StyleDeclaration events (a value, not a stylesheet)', () => {
  const set = (value: unknown, property = 'background') =>
    incremental({ source: 13, id: 1, set: { property, value, priority: 'important' }, index: [0] });

  it.each([
    ['a url()', 'url("/u/a?key=SECRET")', `url("/u/a?key=${R}")`],
    ['an unclosed string', 'url("/u/a?key=SECRET', `url("${R}`],
    ['an unclosed bracket', 'url(/u/a?key=SECRET', `url(/u/a?key=${R}`],
    [
      'an unclosed function around it',
      'var(--a, url(/u/a?key=SECRET)',
      `var(--a, url(/u/a?key=${R})`,
    ],
    ['image-set()', 'image-set("/u/a?key=SECRET" 1x)', `image-set("/u/a?key=${R}" 1x)`],
    [
      '-webkit-image-set()',
      '-webkit-image-set(url(/u/a?key=SECRET) 1x)',
      `-webkit-image-set(url(/u/a?key=${R}) 1x)`,
    ],
  ])('scrubs %s', (_label, value, expected) => {
    const out = scrub(set(value));
    expect(out.data.set).toEqual({
      property: 'background',
      value: expected,
      priority: 'important',
    });
    expect(out.data.index).toEqual([0]);
  });

  it('scrubs a custom property', () => {
    expect(scrub(set('url(/u/a?key=SECRET)', '--bg')).data.set.value).toBe(`url(/u/a?key=${R})`);
  });

  it.each([
    ['red'],
    [null],
    [12],
    [undefined],
  ])('leaves the value %j as the same event', (value) => {
    const event = set(value);
    expect(scrub(event)).toBe(event);
  });

  it('leaves a removeProperty event as it is', () => {
    const event = incremental({ source: 13, id: 1, remove: { property: 'url(' }, index: [0] });
    expect(scrub(event)).toBe(event);
  });
});

describe('AdoptedStyleSheet events', () => {
  it('scrubs the rules of each new sheet, and nothing else', () => {
    const clean = { styleId: 2, rules: [{ rule: PLAIN, index: 0 }] };
    const event = incremental({
      source: 15,
      id: 1,
      styleIds: [1, 2],
      styles: [{ styleId: 1, rules: [{ rule: URL_RULE, index: 0 }] }, clean],
    });
    const out = scrub(event);
    expect(out.data).toEqual({
      source: 15,
      id: 1,
      styleIds: [1, 2],
      styles: [{ styleId: 1, rules: [{ rule: URL_RULE_OUT, index: 0 }] }, clean],
    });
    expect(out.data.styles[1]).toBe(clean);
  });

  it.each([
    ['only the ids of known sheets', { styleIds: [1] }],
    [
      'sheets with nothing to redact',
      { styles: [{ styleId: 1, rules: [{ rule: PLAIN, index: 0 }] }] },
    ],
  ])('returns the same event object for %s', (_label, data) => {
    const event = incremental({ source: 15, id: 1, ...data });
    expect(scrub(event)).toBe(event);
  });
});

const text = (textContent: string, more: Record<string, unknown> = {}) => ({
  type: 3,
  textContent,
  id: 9,
  ...more,
});
const element = (tagName: string, childNodes: unknown[]) => ({
  type: 2,
  tagName,
  attributes: {},
  childNodes,
  id: 8,
});
const snapshot = (node: unknown) =>
  ({ type: 2, data: { node }, timestamp: 1 }) as unknown as eventWithTime;

describe('<style> text in a FullSnapshot', () => {
  it.each([
    ['marked isStyle by the recorder', element('div', [text(URL_RULE, { isStyle: true })])],
    ['a child of a <style>', element('style', [text(URL_RULE)])],
    [
      'a child of an SVG <style>, which the recorder does not mark',
      element('svg', [element('style', [text(URL_RULE)])]),
    ],
    ['a child of a <STYLE>', element('STYLE', [text(URL_RULE)])],
  ])('is scrubbed when %s', (_label, node) => {
    const out = JSON.stringify(scrub(snapshot(node)));
    expect(out).not.toContain('SECRET');
    expect(out).toContain(R);
  });

  it.each([
    ['p'],
    ['pre'],
    ['code'],
    ['script'],
    ['styles'],
  ])('never changes the text of a <%s> that shows CSS', (tag) => {
    const event = snapshot(element(tag, [text('url(/p?key=SECRET)')]));
    expect(scrub(event)).toBe(event);
  });

  it('does not pass "inside a <style>" on to a grandchild', () => {
    const event = snapshot(element('style', [element('p', [text('url(/p?key=SECRET)')])]));
    expect(scrub(event)).toBe(event);
  });

  it('keeps a comment node', () => {
    const event = snapshot(
      element('style', [{ type: 5, textContent: 'url(/p?key=SECRET)', id: 3 }]),
    );
    expect(scrub(event)).toBe(event);
  });

  it('scrubs each text node of one <style> on its own: a url( split over two is a documented limit', () => {
    const out = scrub(snapshot(element('style', [text('a{b:url("/u/a?key=SEC'), text('RET2")}')])));
    const [first, second] = out.data.node.childNodes;
    expect(first.textContent).toBe('a{b:url("'); // the unclosed url( loses its piece of the secret
    expect(second.textContent).toBe('RET2")}'); // the continuation is not
  });
});

describe('<style> text in a Mutation', () => {
  // the recorder's mirror: 1 is a <style>, 2 a <p>, 11 and 12 their text nodes, 3 an SVG <style> and 13 its text
  const style = { nodeName: 'STYLE' };
  const paragraph = { nodeName: 'P' };
  const nodes: Record<number, unknown> = {
    1: style,
    2: paragraph,
    3: { nodeName: 'style' },
    11: { nodeName: '#text', parentNode: style },
    12: { nodeName: '#text', parentNode: paragraph },
    13: { nodeName: '#text', parentNode: { nodeName: 'style' } },
    14: { nodeName: '#text', parentNode: null },
  };
  const getNode = (id: number) => nodes[id] ?? null;
  const mutation = (data: Record<string, unknown>) =>
    incremental({ source: 0, texts: [], attributes: [], removes: [], adds: [], ...data });

  it.each([1, 3])('scrubs a text node added under the <style> %d', (parentId) => {
    const out = scrub(
      mutation({ adds: [{ parentId, nextId: null, node: text(URL_RULE) }] }),
      getNode,
    );
    expect(out.data.adds[0]).toEqual({ parentId, nextId: null, node: text(URL_RULE_OUT) });
  });

  it('scrubs an added text node the recorder marked, whatever the mirror says', () => {
    const add = { parentId: 99, nextId: null, node: text(URL_RULE, { isStyle: true }) };
    expect(scrub(mutation({ adds: [add] })).data.adds[0].node.textContent).toBe(URL_RULE_OUT);
  });

  it.each([11, 13])('scrubs a changed text node %d of a <style>', (id) => {
    const out = scrub(mutation({ texts: [{ id, value: URL_RULE }] }), getNode);
    expect(out.data.texts).toEqual([{ id, value: URL_RULE_OUT }]);
  });

  it.each([
    ['a paragraph', 12],
    ['a node with no parent', 14],
    ['an id the mirror does not know', 99],
  ])('never changes the text of %s', (_label, id) => {
    const event = mutation({ texts: [{ id, value: 'url(/p?key=SECRET)' }] });
    expect(scrub(event, getNode)).toBe(event);
  });

  it('never changes a text node added under a paragraph', () => {
    const event = mutation({
      adds: [{ parentId: 2, nextId: null, node: text('url(/p?key=SECRET)') }],
    });
    expect(scrub(event, getNode)).toBe(event);
  });

  it('without a mirror changes only what the recorder marked', () => {
    const event = mutation({ texts: [{ id: 11, value: URL_RULE }] });
    expect(scrub(event)).toBe(event);
  });

  it('keeps a null text value', () => {
    const event = mutation({ texts: [{ id: 11, value: null }] });
    expect(scrub(event, getNode)).toBe(event);
  });

  it('reports a change of texts alone, of adds alone and of attributes alone', () => {
    const both = scrub(
      mutation({
        texts: [
          { id: 11, value: URL_RULE },
          { id: 12, value: 'x' },
        ],
        attributes: [{ id: 2, attributes: { style: 'b:url(/u?key=SECRET)' } }],
      }),
      getNode,
    );
    expect(both.data.texts).toEqual([
      { id: 11, value: URL_RULE_OUT },
      { id: 12, value: 'x' },
    ]);
    expect(both.data.attributes[0].attributes.style).toBe(`b:url(/u?key=${R})`);
  });
});

describe('@import with a string URL', () => {
  it.each([
    ['plain', '@import "/i?key=SECRET";', `@import "/i?key=${R}";`],
    ['single quoted, upper case', "@IMPORT '/i?key=SECRET';", `@IMPORT '/i?key=${R}';`],
    ['layer()', '@import "/i?key=SECRET" layer(a);', `@import "/i?key=${R}" layer(a);`],
    [
      'supports() and media',
      '@import "/i?key=SECRET" supports(display: grid) screen;',
      `@import "/i?key=${R}" supports(display: grid) screen;`,
    ],
    ['no blank', '@import"/i?key=SECRET";', `@import"/i?key=${R}";`],
    [
      'comments between',
      '@import /* a */ /* b */ "/i?key=SECRET";',
      `@import /* a */ /* b */ "/i?key=${R}";`,
    ],
    ['an escaped name', '@\\69mport "/i?key=SECRET";', `@\\69mport "/i?key=${R}";`],
    [
      'the second of two',
      '@import "a.css";@import "/i?key=SECRET";',
      `@import "a.css";@import "/i?key=${R}";`,
    ],
    ['unclosed at the end', '@import "/i?key=SECRET-LONG-ENOUGH', `@import "${R}`],
    ['userinfo', '@import "https://u:SECRET@h/a.css";', `@import "https://u:${R}@h/a.css";`],
  ])('is redacted: %s', (_label, input, expected) => {
    expect(css(input)).toBe(expected);
  });

  it.each([
    ['in a string', 'a{content:"@import \'/i?key=SECRET\'"}'],
    ['in a comment', '/* @import "/i?key=SECRET"; */'],
    ['another at-rule', '@charset "/i?key=SECRET";'],
    ['a longer at-rule name', '@imports "/i?key=SECRET";'],
    ['a name, not an at-keyword', 'import "/i?key=SECRET";'],
    ['a plain relative import', '@import "theme.css";'],
    ['an @ at the very end', 'a{}@'],
    ['@import at the very end', '@import'],
  ])('is not looked for %s', (_label, input) => {
    expect(css(input)).toBe(input);
  });
});

describe('the cheap check', () => {
  it.each([
    'a{color:red}',
    '.price::after{content:"?key=SECRET"}',
    'a{b:var(--x)}',
  ])('returns a text with no url(, image-set(, @import or escape as it is: %s', (rule) => {
    const event = incremental({ source: 8, id: 1, adds: [{ rule, index: 0 }] });
    expect(scrub(event)).toBe(event);
  });

  it.each([
    ['URL(', 'a{b:URL(/u?key=SECRET)}'],
    ['an escaped url', 'a{b:u\\72l(/u?key=SECRET)}'],
    ['IMAGE-SET(', 'a{b:IMAGE-SET("/u?key=SECRET" 1x)}'],
    ['@Import', '@Import "/u?key=SECRET";'],
  ])('lets %s through', (_label, rule) => {
    expect(css(rule)).not.toContain('SECRET');
  });
});

// A text search for `url(` in a string or a comment can replace everything after it. In a rule event that would drop nested
// rules and move the indexes later events use, so such a rule is scrubbed piece by piece instead.
describe('a rule keeps its blocks', () => {
  it.each([
    [
      'a url( in a string, a nested rule after it',
      '@media screen{.c{content:"url(";background:url(/u?key=SECRET)}.d{color:blue}}',
      `@media screen{.c{content:"url(";background:url(/u?key=${R})}.d{color:blue}}`,
    ],
    [
      'a url( in a comment',
      `@media screen{.c{/* isn't url( */background:url("/u?key=SECRET")}.d{color:blue}}`,
      `@media screen{.c{/* isn't url( */background:url("/u?key=${R}")}.d{color:blue}}`,
    ],
    [
      'a secret in the comment itself',
      `.c{content:"url(";x:y/* url(/u?key=SECRET) */;background:url(/v?key=SECRET)}`,
      `.c{content:"url(";x:y/* url(/u?key=${R}) */;background:url(/v?key=${R})}`,
    ],
    [
      'braces and semicolons inside strings and urls are not boundaries',
      '.c{content:"url(";a:"};";b:url(/u;}?key=SECRET)}',
      `.c{content:"url(";a:"};";b:url(/u;}?key=${R})}`,
    ],
  ])('%s', (_label, input, expected) => {
    expect(css(input)).toBe(expected);
  });

  it('in replaceSync() and in adopted sheets too', () => {
    const rule = '.c{content:"url(";background:url(/u?key=SECRET)}';
    const out = `.c{content:"url(";background:url(/u?key=${R})}`;
    expect(scrub(incremental({ source: 8, styleId: 1, replaceSync: rule })).data.replaceSync).toBe(
      out,
    );
    const adopted = incremental({
      source: 15,
      id: 1,
      styles: [{ styleId: 1, rules: [{ rule, index: 0 }] }],
    });
    expect(scrub(adopted).data.styles[0].rules[0].rule).toBe(out);
  });

  it('empties a piece whose own redaction would still open a block or a string over the rest', () => {
    // the piece ends in a url( that never closes: redacting it takes the text after it, and it is one piece
    const input = '.c{x:f(url(/u?key=SECRET-LONG-ENOUGH) "url(" )}.d{color:blue}';
    const out = css(input);
    expect(out).not.toContain('SECRET');
    expect(out.endsWith('}.d{color:blue}')).toBe(true);
  });
});

describe('what counts as a block', () => {
  it('braces on their own: a redaction that loses only those is redone', () => {
    const rule = '.c{content:"url(";a:b}'; // the text search would take `;a:b}` with it
    expect(css(rule)).toBe(rule);
  });

  it.each(['{', '('])('not the last character of a string that never closes: %s', (bracket) => {
    expect(css(`url("${bracket}`)).toBe('url("');
  });

  it('a piece by piece redo does not use what was remembered of the whole text', () => {
    expect(css('/*url(";*/)')).toBe('/*url("*/)');
  });

  it('empties a piece whose redaction would still change the blocks', () => {
    // the trailing ( goes with the secret, piece or not
    expect(css('url()?key=SECRET-LONG-ENOUGH(')).toBe('');
  });

  it('not the last character of a url that never closes', () => {
    expect(css('url(?key=SECRET-LONG-ENOUGH(')).toBe(`url(?key=${R}`);
  });

  it('the count does not read one text with what was remembered of another', () => {
    expect(css('/*url(*/";/*())')).toBe('/*url(%3Credacted%3E)');
  });

  it('an @import needs the at-keyword itself, not a longer name ending in it', () => {
    const rule = '@import "a.css";iimport "/i?key=SECRET";';
    expect(css(rule)).toBe(rule);
  });
});
