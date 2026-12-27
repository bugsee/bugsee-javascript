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

  it('keeps a comment node, emptied', () => {
    const event = snapshot(
      element('style', [{ type: 5, textContent: 'url(/p?key=SECRET)', id: 3 }]),
    );
    expect(scrub(event).data.node.childNodes).toEqual([{ type: 5, textContent: '', id: 3 }]);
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

  it('leaves a changed text of a paragraph alone', () => {
    const event = mutation({ texts: [{ id: 12, value: 'url(/p?key=SECRET)' }] });
    expect(scrub(event, getNode)).toBe(event);
  });

  // detached before the event was emitted (or no mirror): the parent cannot be asked
  it.each([
    ['a node with no parent', 14, getNode],
    ['an id the mirror does not know', 99, getNode],
    ['no mirror at all', 11, undefined],
  ])('for %s scrubs only a text holding a url( with a query', (_name, id, mirror) => {
    const out = scrub(mutation({ texts: [{ id, value: URL_RULE }] }), mirror);
    expect(out.data.texts).toEqual([{ id, value: URL_RULE_OUT }]);
    const upper = scrub(mutation({ texts: [{ id, value: 'a{b:URL(/p?key=SECRET)}' }] }), mirror);
    expect(upper.data.texts[0].value).toBe(`a{b:URL(/p?key=${R})}`);
    for (const value of [
      'see /p?key=SECRET',
      '?key=SECRET url(',
      'url(/a.png) why',
      // each would be changed if read: no url( at all, no query, the query only before the url(
      '@import "/i?key=SECRET";',
      'a{b:url("https://u:SECRET@h/a")}',
      '@import "/i?key=SECRET";a{b:url(/q.png)}',
      null,
    ]) {
      const event = mutation({ texts: [{ id, value }] });
      expect(scrub(event, mirror)).toBe(event);
    }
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

// Rule events address rules by index, and a `<style>`'s text is its rules: only the readings that go by CSS tokens run
// there, so a redaction stays inside a url or a string.
describe('whole rules keep their structure', () => {
  it.each([
    [
      'a url( in a string, a nested rule after it',
      '@media screen{.c{content:"url(";background:url(/u?key=SECRET)}.d{color:blue}}',
    ],
    [
      'a url( in a comment',
      `@media screen{.c{/* isn't url( */background:url("/u?key=SECRET")}.d{color:blue}}`,
    ],
    ['@import behind a comment holding url(', '@import /* url( */ "/i?key=SECRET" layer(a);'],
    ['@import with no blank and such a comment', '@import/* url( */"/i?key=SECRET";'],
    [
      'an image-set() string behind such a comment',
      '.a{background:/* url( */image-set(/*c*/"/i?key=SECRET" 1x)}',
    ],
  ])('%s', (_label, input) => {
    expect(css(input)).toBe(input.replace('SECRET', R));
  });

  it.each([
    '[style*="url("]{color:red}',
    'div[style*="background:url("]{background-size:cover}',
    '@media screen{[style*="url("]{color:red}.b{color:blue}}',
    '.k::after{content:"url("}.a{color:blue}',
  ])('a url( inside a string is not one: %s', (rule) => {
    expect(css(rule)).toBe(rule);
    const styleText = snapshot(element('style', [text(rule)]));
    expect(scrub(styleText)).toBe(styleText);
  });

  it('leaves text no browser requests, which the text search of an attribute redacts', () => {
    const rule = '.a{}/* url(/u?key=SECRET) */';
    expect(css(rule)).toBe(rule);
  });

  it.each(['replace', 'replaceSync'])('the same for %s()', (method) => {
    const rule = '.c{content:"url(";background:url(/u?key=SECRET)}';
    expect(scrub(incremental({ source: 8, styleId: 1, [method]: rule })).data[method]).toBe(
      rule.replace('SECRET', R),
    );
  });

  it('the same for adopted sheets and <style> text', () => {
    const rule = '.c{content:"url(";background:url(/u?key=SECRET)}';
    const adopted = incremental({
      source: 15,
      id: 1,
      styles: [{ styleId: 1, rules: [{ rule, index: 0 }] }],
    });
    expect(scrub(adopted).data.styles[0].rules[0].rule).toBe(rule.replace('SECRET', R));
    const style = snapshot(element('style', [text(rule)]));
    expect(scrub(style).data.node.childNodes[0].textContent).toBe(rule.replace('SECRET', R));
  });

  it('the same for a changed or added <style> text', () => {
    const rule = '.k::after{content:"url("}.a{color:blue}';
    const getNode = () => ({ nodeName: 'STYLE', parentNode: { nodeName: 'STYLE' } });
    const changed = incremental({
      source: 0,
      texts: [{ id: 1, value: rule }],
      attributes: [],
      adds: [],
    });
    expect(scrub(changed, getNode)).toBe(changed);
    const added = incremental({
      source: 0,
      texts: [],
      attributes: [],
      adds: [{ parentId: 2, node: text(rule) }],
    });
    expect(scrub(added, getNode)).toBe(added);
  });

  it('a declaration value is not a rule: the text searches still run there', () => {
    const event = incremental({
      source: 13,
      id: 1,
      set: { property: 'a', value: '/* url(/u?key=SECRET) */' },
      index: [0],
    });
    expect(scrub(event).data.set.value).toBe(`/* url(/u?key=${R}) */`);
  });

  it('an @import string is redacted in an attribute too, where every reading runs', () => {
    const node = element('style', []);
    const event = snapshot({ ...node, attributes: { _cssText: '@import "/i?key=SECRET";' } });
    expect(scrub(event).data.node.attributes._cssText).toBe(`@import "/i?key=${R}";`);
  });

  it('an @import needs the at-keyword itself, not a longer name ending in it', () => {
    const rule = '@import "a.css";iimport "/i?key=SECRET";';
    expect(css(rule)).toBe(rule);
  });
});

// The sanitizer re-encodes a nested URL, and leaves quotes and parentheses bare: `%27` (or `\'`) came back as a live quote
// that swallowed the rules after it.
describe('a redaction never brings in a bare quote or parenthesis', () => {
  const NESTED = '/_img?src=https%3A%2F%2Fcdn.x%2F';
  const OUT = '/_img?src=https%3A%2F%2Fcdn.x%2F';
  const TAIL = '%3Fkey%3D%253Credacted%253E';

  it.each([
    [
      'a percent-encoded quote',
      `'${NESTED}bob%27s.png%3Fkey%3DSECRET'`,
      `'${OUT}bob%27s.png${TAIL}'`,
    ],
    ['an escaped quote', `'${NESTED}bob\\'s.png%3Fkey%3DSECRET'`, `'${OUT}bob%5C%27s.png${TAIL}'`],
    [
      'a blank the sanitizer encodes beside it',
      `'${NESTED}my pic bob%27s.png%3Fkey%3DSECRET'`,
      `'${OUT}my%20pic%20bob%27s.png${TAIL}'`,
    ],
    [
      'unquoted, percent-encoded parentheses',
      `${NESTED}a%281%29.png%3Fkey%3DSECRET`,
      `${OUT}a%281%29.png${TAIL}`,
    ],
    ['a double quote', `"${NESTED}bob%22s.png%3Fkey%3DSECRET"`, `"${OUT}bob%22s.png${TAIL}"`],
    [
      'a quote the url already held stays',
      `"${NESTED}bob's.png%3Fkey%3DSECRET"`,
      `"${OUT}bob's.png${TAIL}"`,
    ],
  ])('%s', (_label, argument, expected) => {
    expect(css(`.y{background:url(${argument})}.z{color:red}`)).toBe(
      `.y{background:url(${expected})}.z{color:red}`,
    );
  });

  it('in an attribute and an @import string too', () => {
    const rule = `@import '${NESTED}bob%27s.css%3Fkey%3DSECRET' screen;`;
    const out = `@import '${OUT}bob%27s.css${TAIL}' screen;`;
    expect(css(rule)).toBe(out);
    const node = element('style', []);
    const event = snapshot({ ...node, attributes: { _cssText: rule } });
    expect(scrub(event).data.node.attributes._cssText).toBe(out);
  });

  it.each([
    [
      'outside the redacted part',
      `.y{b:url("/a\\"b.png?key=SECRET")}`,
      `.y{b:url("/a\\"b.png?key=${R}")}`,
    ],
    [
      'inside the redacted value',
      `.y{b:url("/a.png?key=SE\\"CRET")}`,
      `.y{b:url("/a.png?key=${R}")}`,
    ],
  ])('an escape the sanitizer leaves alone stays: %s', (_label, input, expected) => {
    expect(css(input)).toBe(expected);
  });
});

describe('rule text is read as the browser reads it', () => {
  it.each([
    [
      'an unbalanced ( in an unquoted url',
      '.y{background:url(/img/a(1.png)}.z{color:red}.w{color:blue}',
    ],
    ['a url( inside an unquoted url', '.y{background:url(url(/a.png)}.z{color:red}'],
    ['two such urls', '.y{background:url(/a(1.png)}.z{background:url(/q.png)}.w{color:blue}'],
    ['text glued to a url', '.y{a:url(/a)x(?key=SECRET}.z{color:red}'],
    ['a bad @import url with a blank', '@import url(/a.css?key=SE CRET);.z{color:red}'],
    ['a bad @import url with a quote', "@import url(/a.css?key='SECRET');.z{color:red}"],
    ['a bad url with a double quote', '.y{a:url(/a?key="SECRET")}'],
    ['a no-break space before a quote', '.y{a:url(\u00a0"/a.png)}.z{color:red}'],
    ['the same, nested', '@media screen{.y{a:url(\u00a0"/a.png)}.z{color:red}}'],
    ['a bad url with a lone backslash', '.y{a:url(/a?key=SECRET\\\n)}.z{color:red}'],
    ['a parenthesis, no browser requests it', '.y{a:url(/img/a(1).png?key=SECRET)}'],
    ['an over-long bad url', `.y{a:url(/a(?key=SECRET${'x'.repeat(9000)})}.z{color:red}`],
  ])('%s is left alone', (_name, rule) => {
    expect(css(rule)).toBe(rule);
  });

  it.each([
    [
      'an escaped blank and parenthesis',
      '.y{a:url(/a\\ \\(b?key=SECRET)}',
      `.y{a:url(/a\\ \\(b?key=${R})}`,
    ],
    ['blanks around the url', '.y{a:url(  /a?key=SECRET\n)}', `.y{a:url(  /a?key=${R}\n)}`],
    ['a CRLF after a hex escape', '.y{a:url(/a\\62\r\nc?key=SECRET)}', ''],
    ['a backslash that ends the text', '.y{a:url(/a?key=SECRET\\', ''],
    ['a no-break space inside the url', '.y{a:url(/a\u00a0b?key=SECRET)}', ''],
    ['an unclosed url at the end', '.y{a:url(/a?key=SECRET', `.y{a:url(/a?key=${R}`],
    [
      'an over-long url, and what follows it',
      `.y{a:url(/a?key=SECRET${'x'.repeat(9000)})}.z{c:"(";d:url(/q.png)}`,
      `.y{a:url(${R})}.z{c:"(";d:url(/q.png)}`,
    ],
  ])('%s is still redacted', (_name, rule, out) => {
    const scrubbed = css(rule);
    expect(scrubbed).not.toContain('SECRET');
    if (out !== '') expect(scrubbed).toBe(out);
    else expect(scrubbed).toContain(`key=${R}`);
  });

  it('reads a redacted url once more, for a deeper nested secret', () => {
    const rule = '.y{b:url("/i?u=%2Fx%253Fkey%253DSECRET%3Fkey%3DK")}';
    expect(css(rule)).toBe(`.y{b:url("${R}")}`);
  });
});

describe('a CSS escape that re-encoding would hide', () => {
  const body = 'background:url(/i?u=%2Fa%281.png%3F\\6b ey=SECRET%26key%3DK)';

  it('replaces the url whole, in a rule and in a declaration', () => {
    expect(css(`.y{${body}}`)).toBe(`.y{background:url(${R})}`);
    const value = scrub(incremental({ source: 13, set: { property: 'b', value: body } }));
    expect(value.data.set.value).not.toContain('SECRET');
  });
});

describe('an over-long url in rule text ends where the browser ends it', () => {
  it.each([
    ['a comment opener in its body', '/*', '}.z{c:red}/* c */'],
    ['glued text after it', '', 'x(?key=OTHER)}.z{c:red}'],
  ])('%s', (_name, end, rest) => {
    const rule = `.y{a:url(/a${'x'.repeat(9000)}${end})${rest}`;
    expect(css(rule)).toBe(`.y{a:url(${R})${rest}`);
  });
});

describe('rule text is read in linear time', () => {
  it.each([
    ['blanks inside an unclosed url', (n: number) => `.y{a:url(/a${' '.repeat(n)}x`],
    ['blanks inside a closed url', (n: number) => `.y{a:url(/a${' '.repeat(n)}x)}`],
  ])('%s', (_name, make) => {
    const started = performance.now();
    css(make(200_000)); // quadratic: tens of seconds
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('a style attribute, a no-break space before the quote', () => {
  it('is read as before: a string', () => {
    const node = element('div', []);
    const event = snapshot({ ...node, attributes: { style: 'a:url(\u00a0"/p?key=SECRET")' } });
    expect(scrub(event).data.node.attributes.style).toBe(`a:url(\u00a0"/p?key=${R}")`);
  });
});

describe('only CSS blanks are trimmed from an unquoted url in rule text', () => {
  // a no-break space is part of the url: trimmed as a blank, the escape's own blank stayed before it and made a bad url
  it.each([
    ['a CRLF after a hex escape', '\\65\r\n\u00a0'],
    ['a space after a hex escape', '\\65 \u00a0'],
    ['a byte order mark', '\\65 \ufeff'],
    ['an escaped space', '\\ \u00a0'],
  ])('%s: the @import stays valid', (_name, tail) => {
    const out = css(`@import url(/a?key=SECRET${tail});.z{color:red}`);
    expect(out).toBe(`@import url(/a?key=${R});.z{color:red}`);
  });

  it('reads an absolute url after blanks as one', () => {
    expect(css('.y{a:url(  https://u:SECRET@h/a)}')).not.toContain('SECRET');
  });

  it('keeps the blanks around the url', () => {
    expect(css('.y{a:url(\t\n /a?key=SECRET \r\f)}')).toBe(`.y{a:url(\t\n /a?key=${R} \r\f)}`);
  });
});

describe('a style attribute keeps trimming as before', () => {
  it('leaves a no-break space outside the url', () => {
    const style = 'a:url(\u00a0/a?key=SECRET\u00a0)';
    const out = scrub(snapshot({ ...element('div', []), attributes: { style } }));
    expect(out.data.node.attributes.style).toBe(`a:url(\u00a0/a?key=${R}\u00a0)`);
  });
});

describe('what comes before and inside an unquoted url in rule text', () => {
  // a browser requests these as relative urls; the userinfo is still redacted, as before
  it.each([
    '\u00a0',
    '\ufeff',
    '\u3000',
    ' \u00a0',
  ])('redacts the userinfo after the leading blank %j', (lead) => {
    expect(css(`@import url(${lead}https://u:SECRET@h/a);`)).not.toContain('SECRET');
  });

  // a non-printable character makes the url bad: it is left alone, so the rule stays invalid
  it.each([
    '\u000b',
    '\u0001',
    '\u0008',
    '\u000e',
    '\u001f',
    '\u007f',
  ])('leaves a url with %j alone', (char) => {
    for (const rule of [
      `@import url(/v?key=SECRET${char});.z{color:red}`,
      `.y{a:url(/v?key=SECRET${char}\\65 )}`,
    ]) {
      expect(css(rule)).toBe(rule);
    }
  });
});
