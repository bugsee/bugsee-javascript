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

// A comment added and changed in one task is not yet known as skipped when its change is read (#941).
describe('a text change of a node the recorder skipped', () => {
  const mutation = (texts: unknown[]) =>
    ({
      type: 3,
      data: { source: 0, texts, attributes: [], removes: [], adds: [] },
      timestamp: 1,
    }) as unknown as eventWithTime;
  const textsOf = (event: eventWithTime) =>
    (event as unknown as { data: { texts: unknown } }).data.texts;

  it('is dropped, whatever it holds, and the others are kept', () => {
    const event = mutation([
      { id: -2, value: 'SECRET' },
      { id: 5, value: 'kept' },
      { id: -1, value: 'SECRET' },
      { id: 0, value: 'zero' },
    ]);
    expect(textsOf(scrubEventUrls(event))).toEqual([
      { id: 5, value: 'kept' },
      { id: 0, value: 'zero' },
    ]);
  });

  it('leaves an event with none as the same event', () => {
    const event = mutation([{ id: 5, value: 'kept' }]);
    expect(scrubEventUrls(event)).toBe(event);
  });
});
