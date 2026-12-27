// An attribute whose value is wholly a URL (#941).
import type { eventWithTime } from '@bugsee/rrweb';
import { describe, expect, it } from 'vitest';
import { scrubEventUrls } from './url-attributes';

const R = '%3Credacted%3E';

const snapshot = (attributes: Record<string, unknown>) =>
  ({
    type: 2,
    data: { node: { type: 2, tagName: 'x-card', attributes, childNodes: [] } },
    timestamp: 1,
  }) as unknown as eventWithTime;
const scrubbed = (name: string, value: string): unknown =>
  (
    scrubEventUrls(snapshot({ [name]: value })) as unknown as {
      data: { node: { attributes: Record<string, unknown> } };
    }
  ).data.node.attributes[name];

describe('an attribute that is wholly a URL', () => {
  it.each([
    ['data-url', '/p?key=SECRET', `/p?key=${R}`],
    ['data-original', 'https://cdn.x/i.png?key=SECRET', `https://cdn.x/i.png?key=${R}`],
    ['api-endpoint', '//cdn.x/a?key=SECRET', `//cdn.x/a?key=${R}`],
    ['url', ' \n/p?key=SECRET  ', ` \n/p?key=${R}  `],
    ['title', 'https://u:SECRET@h/a', `https://u:${R}@h/a`],
  ])('%s is scrubbed as a URL, its blanks kept', (name, value, out) => {
    expect(scrubbed(name, value)).toBe(out);
  });

  it.each([
    ['a URL inside a sentence', 'see https://h/p?key=SECRET now'],
    ['JSON holding one', '{"api":"/p?key=SECRET"}'],
    ['a relative URL with no leading slash', 'p?key=SECRET'],
    ['code', "location='/p?key=SECRET'"],
    ['a URL with nothing secret', 'https://h/a/b.png?w=2'],
    ['an inline image', 'data:image/png;base64,AA//'],
    ['plain words', 'a b'],
    ['nothing', ''],
  ])('leaves %s as the same event', (_name, value) => {
    const event = snapshot({ 'data-x': value });
    expect(scrubEventUrls(event)).toBe(event);
  });

  it('applies to an attribute change and to an added node', () => {
    const event = {
      type: 3,
      data: {
        source: 0,
        texts: [],
        removes: [],
        attributes: [{ id: 1, attributes: { 'data-url': '/p?key=SECRET' } }],
        adds: [
          {
            parentId: 1,
            nextId: null,
            node: { type: 2, tagName: 'div', attributes: { url: '/q?key=SECRET' }, childNodes: [] },
          },
        ],
      },
      timestamp: 1,
    } as unknown as eventWithTime;
    expect(JSON.stringify(scrubEventUrls(event))).not.toContain('SECRET');
  });
});

// An HTML comment is recorded with no text: the node keeps its place, which later changes are placed against (#941).
describe('HTML comments', () => {
  const event = (type: number, data: unknown) =>
    ({ type, data, timestamp: 1 }) as unknown as eventWithTime;
  const comment = { type: 5, id: 3, textContent: 'SECRET' };
  const emptied = { type: 5, id: 3, textContent: '' };
  const element = (child: unknown) => ({
    type: 2,
    id: 2,
    tagName: 'div',
    attributes: {},
    childNodes: [child],
  });

  it('are emptied in a snapshot and in an added node', () => {
    const dataOf = (e: eventWithTime) => (e as unknown as { data: unknown }).data;
    expect(dataOf(scrubEventUrls(event(2, { node: element(comment) })))).toEqual({
      node: element(emptied),
    });
    const adds = (node: unknown) => [{ parentId: 1, nextId: null, node }];
    expect(dataOf(scrubEventUrls(event(3, { source: 0, adds: adds(comment) })))).toEqual({
      source: 0,
      adds: adds(emptied),
    });
  });

  it('are emptied when their text changes, which the live node says, and no other text is', () => {
    const texts = [
      { id: 3, value: 'SECRET' },
      { id: 4, value: 'kept' },
    ];
    const live: Record<number, { nodeName: string; parentNode: { nodeName: string } }> = {
      3: { nodeName: '#comment', parentNode: { nodeName: 'DIV' } },
      4: { nodeName: '#text', parentNode: { nodeName: 'DIV' } },
    };
    const out = scrubEventUrls(event(3, { source: 0, texts }), (id) => live[id]);
    expect((out as unknown as { data: { texts: unknown } }).data.texts).toEqual([
      { id: 3, value: '' },
      { id: 4, value: 'kept' },
    ]);
  });

  it('that are empty already leave the event as it was', () => {
    const snapshot = event(2, { node: element(emptied) });
    expect(scrubEventUrls(snapshot)).toBe(snapshot);
    const change = event(3, { source: 0, texts: [{ id: 3, value: '' }] });
    expect(scrubEventUrls(change, () => ({ nodeName: '#comment' }))).toBe(change);
  });
});

// The recorded choice (an input event) carries the option's value as it is, and replay matches the two (#941).
describe("a select's and an option's value", () => {
  const url = '/b?token=SECRET';
  const scrubbed = '/b?token=%3Credacted%3E';
  const event = (type: number, data: unknown) =>
    ({ type, data, timestamp: 1 }) as unknown as eventWithTime;
  const element = (tagName: string, childNodes: unknown[] = []) => ({
    type: 2,
    id: 2,
    tagName,
    attributes: { value: url, 'data-url': url },
    childNodes,
  });
  const attributesOf = (tagName: string) => {
    const out = scrubEventUrls(event(2, { node: element(tagName) }));
    return (out as unknown as { data: { node: { attributes: unknown } } }).data.node.attributes;
  };

  it('stays as recorded, and their other attributes are scrubbed', () => {
    for (const tagName of ['select', 'option']) {
      expect(attributesOf(tagName)).toEqual({ value: url, 'data-url': scrubbed });
    }
    expect(attributesOf('input')).toEqual({ value: scrubbed, 'data-url': scrubbed });
  });

  it('stays as recorded when it changes, which the live node says', () => {
    const attributes = [{ id: 3, attributes: { value: url } }];
    const changed = event(3, { source: 0, attributes });
    for (const nodeName of ['SELECT', 'OPTION']) {
      expect(scrubEventUrls(changed, () => ({ nodeName }))).toBe(changed);
    }
    for (const nodeName of ['INPUT', 'MY-OPTION', 'OPTIONS']) {
      const out = scrubEventUrls(changed, () => ({ nodeName }));
      expect((out as unknown as { data: { attributes: unknown } }).data.attributes).toEqual([
        { id: 3, attributes: { value: scrubbed } },
      ]);
    }
    expect(scrubEventUrls(changed)).not.toBe(changed);
  });
});

// Radios and `<details>` group by `name`, a shadow tree places children by `slot`: two values must not become one (#941).
describe('a name and a slot', () => {
  it('are identifiers, left as recorded', () => {
    const attributes = { name: '/q?token=AAA', slot: '/q?token=BBB' };
    const event = {
      type: 2,
      data: { node: { type: 2, id: 2, tagName: 'input', attributes, childNodes: [] } },
      timestamp: 1,
    } as unknown as eventWithTime;
    expect(scrubEventUrls(event)).toBe(event);
  });
});
