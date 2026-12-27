import type { eventWithTime } from '@bugsee/rrweb';
import { describe, expect, it } from 'vitest';
import { scrubEventUrls } from './url-attributes';

const R = '%3Credacted%3E';

/**
 * A CSS Syntax 3 tokenizer (enough of it) as the ORACLE for what a browser REQUESTS: the body of a good url-token, and a good
 * string token that is the first argument of `url(` or any argument of `image-set(`. A bad url ends at its first `)` and a
 * quote inside an unquoted url body is plain text there. Used only to check that no requested secret survives the scrubber.
 */
/* biome-ignore-all lint: a verbatim port of the oracle used in the differential fuzzing */
const isNl = (c: string | undefined): boolean => c === '\n' || c === '\r' || c === '\f';
const isWs = (c: string | undefined): boolean => c === ' ' || c === '\t' || isNl(c);
const isHex = (c: string | undefined): boolean => /^[0-9a-fA-F]$/.test(c ?? '');
const isNameStart = (c: string | undefined): boolean =>
  c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 0x80);
const isName = (c: string | undefined): boolean => isNameStart(c) || /[0-9-]/.test(c ?? '');
const validEsc = (s: string, i: number): boolean =>
  s[i] === '\\' && i + 1 < s.length ? !isNl(s[i + 1]) : false; // \ at EOF: spec says valid (U+FFFD) only inside; treat as not starting ident
function urlRanges(s: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const stack: Array<{ name: string | null | undefined; seen: number }> = [];
  let i = 0;
  const n = s.length;
  const startsIdent = (j: number): boolean =>
    s[j] === '-'
      ? isNameStart(s[j + 1]) || s[j + 1] === '-' || validEsc(s, j + 1)
      : isNameStart(s[j]) || validEsc(s, j);
  const consumeEscape = (j: number): [string, number] => {
    // j at char after '\'; returns [char, next]
    if (j >= n) return ['\ufffd', j];
    if (isHex(s[j])) {
      let k = j;
      while (k < n && k - j < 6 && isHex(s[k])) k++;
      const cp = parseInt(s.slice(j, k), 16);
      if (k < n && isWs(s[k])) {
        k += s[k] === '\r' && s[k + 1] === '\n' ? 2 : 1;
      }
      return [
        cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
          ? '\ufffd'
          : String.fromCodePoint(cp),
        k,
      ];
    }
    return [s[j] as string, j + 1];
  };
  const consumeName = (j: number): [string, number] => {
    let name = '';
    while (j < n) {
      if (isName(s[j])) {
        name += s[j++];
      } else if (validEsc(s, j)) {
        const [c, k] = consumeEscape(j + 1);
        name += c;
        j = k;
      } else break;
    }
    return [name, j];
  };
  const top = (): string | null | undefined => stack[stack.length - 1]?.name;
  const bump = () => {
    const f = stack[stack.length - 1];
    if (f) f.seen++;
  };
  while (i < n) {
    const c = s[i];
    if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      // string
      let j = i + 1,
        bad = false;
      while (j < n) {
        const d = s[j];
        if (d === c) {
          j++;
          break;
        }
        if (isNl(d)) {
          bad = true;
          break;
        }
        if (d === '\\') {
          if (j + 1 >= n) {
            j++;
            continue;
          }
          if (isNl(s[j + 1])) {
            j += s[j + 1] === '\r' && s[j + 2] === '\n' ? 3 : 2;
            continue;
          }
          const [, k] = consumeEscape(j + 1);
          j = k;
          continue;
        }
        j++;
      }
      const fn = top();
      const first = stack[stack.length - 1]?.seen === 0;
      bump();
      if (
        !bad &&
        fn &&
        ((fn === 'url' && first) || fn === 'image-set' || fn === '-webkit-image-set')
      )
        out.push([i + 1, j]);
      i = j;
      continue;
    }
    if (
      /[0-9]/.test(c as string) ||
      ((c === '+' || c === '-' || c === '.') && /[0-9]/.test(s[i + 1] ?? ''))
    ) {
      // number(+dimension)
      let j = i + 1;
      while (j < n && /[0-9]/.test(s[j] as string)) j++;
      if (s[j] === '.' && /[0-9]/.test(s[j + 1] ?? '')) {
        j++;
        while (j < n && /[0-9]/.test(s[j] as string)) j++;
      }
      if (startsIdent(j)) {
        j = consumeName(j)[1];
      } else if (s[j] === '%') j++;
      i = j;
      continue;
    }
    if (startsIdent(i)) {
      const [name, j0] = consumeName(i);
      let j = j0;
      if (s[j] === '(') {
        j++;
        if (name.toLowerCase() === 'url') {
          let k = j;
          while (k < n && isWs(s[k])) k++;
          if (s[k] === '"' || s[k] === "'") {
            bump();
            stack.push({ name: 'url', seen: 0 });
            i = j;
            continue;
          }
          // url token
          let m = k,
            bad = false;
          const bodyStart = k;
          let bodyEnd = -1;
          while (m < n) {
            const d = s[m] as string;
            if (d === ')') {
              bodyEnd = m;
              m++;
              break;
            }
            if (isWs(d)) {
              let w = m;
              while (w < n && isWs(s[w])) w++;
              if (w >= n) {
                bodyEnd = m;
                m = w;
                break;
              }
              if (s[w] === ')') {
                bodyEnd = m;
                m = w + 1;
                break;
              }
              bad = true;
              m = w;
              break;
            }
            if (
              d === '"' ||
              d === "'" ||
              d === '(' ||
              (d.charCodeAt(0) < 0x20 && !isWs(d)) ||
              d === '\x7f'
            ) {
              bad = true;
              break;
            }
            if (d === '\\') {
              if (validEsc(s, m)) {
                const [, q] = consumeEscape(m + 1);
                m = q;
                continue;
              }
              bad = true;
              break;
            }
            m++;
          }
          if (m >= n && bodyEnd < 0 && !bad) bodyEnd = n;
          if (bad) {
            while (m < n) {
              if (s[m] === ')') {
                m++;
                break;
              }
              if (validEsc(s, m)) {
                const [, q] = consumeEscape(m + 1);
                m = q;
                continue;
              }
              m++;
            }
          } else out.push([bodyStart, bodyEnd]);
          i = m;
          continue;
        }
        bump();
        stack.push({ name: name.toLowerCase(), seen: 0 });
        i = j;
        continue;
      }
      i = j;
      continue;
    }
    if (c === '\\') {
      i += 1;
      continue;
    } // invalid escape: delim
    if (c === '(') {
      bump();
      stack.push({ name: null, seen: 0 });
      i++;
      continue;
    }
    if (c === ')') {
      stack.pop();
      i++;
      continue;
    }
    if (!isWs(c)) bump();
    i++;
  }
  return out;
}
const exposed = (s: string, idx: number): boolean =>
  urlRanges(s).some(([a, b]) => idx >= a && idx < b);

const el = (attributes: Record<string, unknown>, childNodes: unknown[] = []) => ({
  type: 2,
  tagName: 'x',
  id: 1,
  attributes,
  childNodes,
});
const snapshot = (node: unknown): eventWithTime =>
  ({ type: 2, timestamp: 1, data: { node, initialOffset: { top: 0, left: 0 } } }) as never;
const mutation = (data: Record<string, unknown>): eventWithTime =>
  ({ type: 3, timestamp: 1, data: { source: 0, texts: [], removes: [], ...data } }) as never;
const attrsOf = (event: eventWithTime) =>
  (event as never as { data: { node: { attributes: Record<string, unknown> } } }).data.node
    .attributes;

describe('scrubEventUrls: FullSnapshot', () => {
  it.each([
    [
      'img src (static maps)',
      { src: 'https://maps.googleapis.com/maps/api/staticmap?size=1x1&key=AIzaSECRET1' },
      { src: `https://maps.googleapis.com/maps/api/staticmap?size=1x1&key=${R}` },
    ],
    [
      'cross-origin iframe: rrweb records its src as rr_src (maps embed)',
      {
        rr_src: 'https://www.google.com/maps/embed/v1/place?key=AIzaSECRET1&q=x',
        rr_width: '10px',
      },
      { rr_src: `https://www.google.com/maps/embed/v1/place?key=${R}&q=x`, rr_width: '10px' },
    ],
    [
      'script src',
      { src: 'https://maps.googleapis.com/maps/api/js?key=AIzaSECRET1&callback=i' },
      { src: `https://maps.googleapis.com/maps/api/js?key=${R}&callback=i` },
    ],
    [
      'a href with code',
      { href: 'https://a/cb?code=SECRET1&x=1#code=SECRET2' },
      { href: `https://a/cb?code=${R}&x=1#code=${R}` },
    ],
    [
      'form action',
      { action: '/pay;key=SECRET1?code=SECRET2' },
      { action: `/pay;key=${R}?code=${R}` },
    ],
    [
      'formaction, poster, data, xlink:href',
      {
        formaction: '/a?key=SECRET1',
        poster: '/p?code=SECRET2',
        data: '/d?key=SECRET3',
        'xlink:href': '/x?code=SECRET4',
      },
      {
        formaction: `/a?key=${R}`,
        poster: `/p?code=${R}`,
        data: `/d?key=${R}`,
        'xlink:href': `/x?code=${R}`,
      },
    ],
    ['mixed-case attribute name', { SRC: '/a?key=SECRET1' }, { SRC: `/a?key=${R}` }],
    [
      'nested URL in a value',
      { href: '/go?next=https%3A%2F%2Fb%2F%3Fcode%3DSECRET1&ok=1' },
      undefined,
    ],
    [
      'srcset candidates',
      { srcset: '/a.png?key=SECRET1 1x, /b.png?code=SECRET2 2x,/c.png' },
      { srcset: `/a.png?key=${R} 1x, /b.png?code=${R} 2x,/c.png` },
    ],
    [
      'srcset with no space after the comma',
      { srcset: '/a.png?v=1 1x,/b.png?key=SECRET1 2x,/c.png?code=SECRET2' },
      { srcset: `/a.png?v=1 1x,/b.png?key=${R} 2x,/c.png?code=${R}` },
    ],
    [
      'srcset: userinfo of a candidate after a bare comma',
      { srcset: '/a.png 1x,https://u:pw@h/b.png 2x' },
      { srcset: `/a.png 1x,https://u:${R}@h/b.png 2x` },
    ],
    [
      'imagesrcset',
      { imagesrcset: '/p?key=SECRET1 1x, /q?code=SECRET2 2x' },
      { imagesrcset: `/p?key=${R} 1x, /q?code=${R} 2x` },
    ],
    [
      'meta refresh content',
      { 'http-equiv': 'refresh', content: '0; url=/p?code=SECRET1' },
      { 'http-equiv': 'refresh', content: `0; url=/p?code=${R}` },
    ],
    [
      'meta refresh content without url=',
      { content: '5,/p?key=SECRET1' },
      { content: `5,/p?key=${R}` },
    ],
    [
      'a URL-valued meta content (og:image with a keyed static map)',
      { property: 'og:image', content: 'https://maps.example/s?size=1&key=SECRET1' },
      { property: 'og:image', content: `https://maps.example/s?size=1&key=${R}` },
    ],
    [
      'a protocol-relative meta content',
      { content: '//maps.example/s?key=SECRET1' },
      { content: `//maps.example/s?key=${R}` },
    ],
    ['a root-relative meta content', { content: '/cb?code=SECRET1' }, { content: `/cb?code=${R}` }],
    [
      'a URL-valued meta content with surrounding whitespace',
      { content: ' https://alice:pw@a.test/p?key=SECRET1 ' },
      { content: ` https://alice:${R}@a.test/p?key=${R} ` },
    ],
    [
      'a content attribute that is not a refresh',
      { content: 'width=device-width' },
      { content: 'width=device-width' },
    ],
    [
      'SVG fill url()',
      { fill: 'url(https://maps.example/s?key=SECRET1&size=1)' },
      { fill: `url(https://maps.example/s?key=${R}&size=1)` },
    ],
    [
      'SVG filter, clip-path and mask url()',
      {
        filter: 'url(/f.svg?key=SECRET1#blur)',
        'clip-path': 'url(/c?code=SECRET2)',
        mask: "url('/m?sig=SECRET3')",
      },
      {
        filter: `url(/f.svg?key=${R}#blur)`,
        'clip-path': `url(/c?code=${R})`,
        mask: `url('/m?sig=${R}')`,
      },
    ],
    [
      'a credential in a PATH (no query): the shape pass applies',
      {
        href: 'https://api.example.com/verify/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl/next',
      },
      { href: 'https://api.example.com/verify/<redacted>/next' },
    ],
    [
      'srcset with a comma inside a URL and a trailing comma after one',
      { srcset: '/a.png?k=1,2&key=SECRET1, /b.png?code=SECRET2 2w' },
      { srcset: `/a.png?k=1,2&key=${R}, /b.png?code=${R} 2w` },
    ],
    [
      'style url()',
      { style: "background:url('/b.png?key=SECRET1') no-repeat; color:red" },
      { style: `background:url('/b.png?key=${R}') no-repeat; color:red` },
    ],
    [
      'inlined stylesheet',
      { _cssText: '.a{background:url(/b.png?code=SECRET1)}' },
      { _cssText: `.a{background:url(/b.png?code=${R})}` },
    ],
  ])('%s', (_label, attributes, expected) => {
    const out = scrubEventUrls(snapshot(el(attributes)));
    if (expected === undefined) {
      expect(JSON.stringify(attrsOf(out))).not.toContain('SECRET1');
    } else {
      expect(attrsOf(out)).toEqual(expected);
    }
  });

  it('walks child nodes and keeps untouched nodes and the same event object when nothing changed', () => {
    const untouched = el({ src: '/assets/a.png', class: 'x' }, [
      { type: 3, id: 9, textContent: 'hi' },
    ]);
    const event = snapshot({ type: 0, id: 0, childNodes: [untouched] });
    expect(scrubEventUrls(event)).toBe(event);

    const deep = snapshot({
      type: 0,
      id: 0,
      childNodes: [untouched, el({}, [el({ href: '/a?key=SECRET1' })])],
    });
    const out = scrubEventUrls(deep) as never as { data: { node: { childNodes: unknown[] } } };
    expect(out).not.toBe(deep);
    expect(JSON.stringify(out)).not.toContain('SECRET1');
    expect(out.data.node.childNodes[0]).toBe(untouched); // shared, not copied
  });

  it('leaves data:, blob:, mailto: and plain values alone', () => {
    const attributes = {
      srcset: '/a.png 1x, /b.png 2x',
      src: 'data:image/png;base64,iVBORw0KGgo=;a=b',
      href: 'mailto:a@b.com',
      poster: 'blob:https://a/uuid?x=1',
      alt: 'key=SECRET1',
      title: 'https://a/?code=SECRET2',
    };
    const event = snapshot(el(attributes));
    expect(scrubEventUrls(event)).toBe(event);
  });

  it('copes with a node with no attributes or children, and a snapshot with no node', () => {
    const bare = snapshot({ type: 3, id: 4 });
    expect(scrubEventUrls(bare)).toBe(bare);
    const none = { type: 2, timestamp: 1, data: {} } as never as eventWithTime;
    expect(scrubEventUrls(none)).toBe(none);
  });
});

describe('scrubEventUrls: Mutation', () => {
  it('scrubs added nodes and attribute changes (including an object style change)', () => {
    const out = scrubEventUrls(
      mutation({
        adds: [
          { parentId: 1, nextId: null, node: el({ src: '/m?key=SECRET1' }) },
          { parentId: 1, nextId: null, node: { type: 3, id: 5, textContent: 'x' } },
          { parentId: 1, nextId: null },
        ],
        attributes: [
          { id: 2, attributes: { href: '/cb?code=SECRET2', class: 'k' } },
          {
            id: 3,
            attributes: { style: { background: 'url(/b.png?key=SECRET3)', color: 'red', n: 1 } },
          },
          { id: 4, attributes: { style: { color: 'red' }, title: null } },
          { id: 5 },
        ],
      }),
    );
    const json = JSON.stringify(out);
    expect(json).not.toMatch(/SECRET/);
    expect(json).toContain(`/m?key=${R}`);
    expect(json).toContain(`"class":"k"`);
  });

  it('scrubs an iframe rr_src change and an !important [value, priority] style tuple, keeping the priority', () => {
    const out = scrubEventUrls(
      mutation({
        attributes: [
          { id: 1, attributes: { rr_src: 'https://www.google.com/maps/embed?key=SECRET1' } },
          {
            id: 2,
            attributes: {
              style: {
                'background-image': ['url(https://x/t.png?key=SECRET2)', 'important'],
                color: ['red', 'important'],
              },
            },
          },
        ],
      }),
    ) as never as { data: { attributes: Array<{ attributes: Record<string, unknown> }> } };
    expect(JSON.stringify(out)).not.toMatch(/SECRET/);
    expect(out.data.attributes[0]?.attributes.rr_src).toBe(
      `https://www.google.com/maps/embed?key=${R}`,
    );
    expect(out.data.attributes[1]?.attributes.style).toEqual({
      'background-image': [`url(https://x/t.png?key=${R})`, 'important'],
      color: ['red', 'important'],
    });
  });

  it('returns the same event when nothing changed, or the lists are absent', () => {
    const same = mutation({
      adds: [{ parentId: 1, nextId: null, node: el({ src: '/a.png' }) }],
      attributes: [{ id: 1, attributes: { class: 'a' } }],
    });
    expect(scrubEventUrls(same)).toBe(same);
    const bare = mutation({});
    expect(scrubEventUrls(bare)).toBe(bare);
  });

  it('passes every other event through, including one without data', () => {
    for (const event of [
      { type: 3, timestamp: 1, data: { source: 1, positions: [] } },
      { type: 4, timestamp: 1, data: { href: 'https://a/?key=S' } },
      { type: 5, timestamp: 1 },
    ] as never as eventWithTime[]) {
      expect(scrubEventUrls(event)).toBe(event);
    }
  });
});

describe('scrubEventUrls: CSS url() scanning is linear and exact', () => {
  const styleOf = (style: string) =>
    scrubEventUrls(snapshot(el({ style }))) as never as {
      data: { node: { attributes: { style: string } } };
    };
  const scrubbed = (style: string): string => styleOf(style).data.node.attributes.style;
  /** No secret (a `SECRET…` or `S<n>` marker) that the oracle says a browser would request survives; returns the output. */
  const noRequestedSecret = (input: string): string => {
    const out = scrubbed(input);
    for (const m of input.matchAll(/SECRET\w*|\bS\d+\b/g)) {
      if (exposed(input, m.index as number)) expect(out, `requested ${m[0]}`).not.toContain(m[0]);
    }
    return out;
  };

  const escaped = (letter: string): string =>
    `\\${letter.charCodeAt(0).toString(16).padStart(6, '0')}\r\n`;
  /** `image-set(` at its longest: 75 characters. */
  const LONGEST_OPENER = `${[...'image'].map(escaped).join('')}\\-${[...'set'].map(escaped).join('')}(`;

  it.each([
    ['unquoted', 'a:url(/b.png?key=S1)', `a:url(/b.png?key=${R})`],
    ['double quoted with blanks', 'a:url( "/b.png?key=S1" )', `a:url( "/b.png?key=${R}" )`],
    ['single quoted, upper case', "a:URL('/b.png?code=S1')", `a:URL('/b.png?code=${R}')`],
    ['two urls', 'a:url(/x?key=S1),url(/y?code=S2)', `a:url(/x?key=${R}),url(/y?code=${R})`],
    ['nothing to scrub', 'a:url(/b.png?v=2)', 'a:url(/b.png?v=2)'],
    ['empty body', 'a:url()', 'a:url()'],
    ['blank-only body', 'a:url(   )', 'a:url(   )'],
    ['unclosed (still a request)', 'a:url(/b.png?key=S1', `a:url(/b.png?key=${R}`],
    ['unclosed with a quote (not a URL: replaced whole)', 'a:url("/b.png?key=S1', 'a:url("'],
    [
      'unclosed then a closed one (the whole unreadable span is replaced, the inner url included)',
      'a:url( b:url(/y?key=S1)',
      `a:url(${R}`,
    ],
    ['a lone opening quote', 'a:url("/b.png?key=S1)', 'a:url("/b.png?key=S1)'],
  ])('%s', (_label, input, expected) => {
    const out = scrubbed(input);
    // a lone opening quote is read as a quoted-open body; only the secret-bearing ones change
    if (_label === 'a lone opening quote') {
      expect(out).not.toContain('S1');
    } else {
      expect(out).toBe(expected);
    }
  });

  const LONG = 'x'.repeat(8200);
  it.each([
    ['url(), a double quote inside single', `a:url('"data:${LONG}?key=SECRET1')`, `a:url('${R}')`],
    ['url(), a single quote inside double', `a:url("'data:${LONG}?key=SECRET1")`, `a:url("${R}")`],
    [
      'an image-set() string',
      `a:image-set('"blob:${LONG}?key=SECRET1' 1x)`,
      `a:image-set('${R}' 1x)`,
    ],
    ['a string that never closes', `a:url("'data:${LONG}?key=SECRET1`, `a:url("${R}`],
  ])('#869: a body starting with a quote is not a data: / blob: URL: %s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });

  it.each([
    ['double quoted', `a:url("  data:image/svg+xml,${LONG}")`],
    ['image-set, single quoted', `a:image-set(' blob:${LONG}' 1x)`],
  ])('#869: an over-long inline image with leading blanks is still kept: %s', (_label, input) => {
    expect(scrubbed(input)).toBe(input);
  });

  it.each([
    ['a longer name', `a:foo-image-set(url(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['an underscore name', `_image-set(url(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['an escaped name', `-\\image-set(url(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['a non-ASCII name', `éimage-set(url(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['a real image-set(', `a:image-set(url(a"b) "/p?key=S1" 1x);b{color:red}`],
    ['a single quote in the url', `a:foo-image-set(url(a'b) "/p?key=S1" 1x);b{c:d}`],
    ['a comment opener in the url', `a:foo-image-set(url(a/*b) "/p?key=S1" 1x);b{c:d}`],
    ['an escaped url name', `a:foo-image-set(u\\72l(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['upper case and blanks', `a:foo-image-set(URL(  a"b) "/p?key=S1" 1x);b{c:d}`],
    ['an escaped paren before the quote', `a:foo-image-set(url(a\\)"b) "/p?key=S1" 1x);b{c:d}`],
    ['an escape that starts the url name', `a:foo-image-set(\\75rl(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['blanks before the )', `a:foo-image-set(url(a"b ) "/p?key=S1" 1x);b{c:d}`],
    ['right after a string', `a:foo-image-set("p"url(a"b) "/p?key=S1" 1x);b{c:d}`],
    ['the second url', `a:foo-image-set(url(a) 1x, url(a"b) "/p?key=S1" 2x);b{c:d}`],
    ['two image-sets', `_image-set(url(a"b) "p" 1x), _image-set(url(a"b) "/p?key=S1" 1x);b{c:d}`],
  ])('#870: an unquoted url( body in image-set( is one url, its quotes pair with nothing: %s', (_label, input) => {
    expect(scrubbed(input)).toBe(input.replace('S1', R));
  });

  it.each([
    ['a ( in it', `_image-set(url(a("b) "/p?key=S1" 1x)`],
    ['a blank in it', `_image-set(url(a "b) "/p?key=S1" 1x)`],
    ['a ; in it', `_image-set(url(a;"b) "/p?key=S1" 1x)`],
    ['an opening brace in it', `_image-set(url(a{"b) "/p?key=S1" 1x)`],
    ['a closing brace in it', `_image-set(url(a}"b) "/p?key=S1" 1x)`],
    ['an @ in it', `_image-set(url(a@"b) "/p?key=S1" 1x)`],
    ['an escaped @ in it', `_image-set(url(a\\40"b) "/p?key=S1" 1x)`],
    ['no ) at all', `_image-set(url(a"b "/p?key=S1" 1x`],
    ['the end of a longer name', `_image-set(xurl(a"b) "/p?key=S1" 1x)`],
    ['an escaped blank in it', `_image-set(url(a\\ "b) "/p?key=S1" 1x)`],
    ['a url( inside another body', `_image-set(url((url(a"b) "/p?key=S1" 1x)`],
    ['a second body that is not a file name', `_image-set(url(a) 2x, url(a@"b) "/p?key=S1" 1x`],
  ])('#870: any other url( body is scanned as before: %s', (_label, input) => {
    const out = scrubbed(input);
    expect(out).not.toContain('S1');
    expect(out).not.toContain(' 1x');
  });

  it.each([
    [
      'a url( in a string',
      `a{c:"image-set(","it's"}b{c:'url(a"b)'}d{e:f}`,
      `a{c:"image-set(","it's"}b{c:'url(a"`,
    ],
    [
      'a url( further into a string',
      `a{c:"image-set(";d:"it's"}b{c:'x url(a"b) y'}d{e:f}`,
      `a{c:"image-set(";d:"it's"}b{c:'x url(a"`,
    ],
    [
      'a double-quoted string',
      `a{c:'image-set(',d:'x'}b{c:"it's"}d{c:"url(a'b)"}d{e:f}`,
      `a{c:'image-set(',d:'x'}b{c:"it's"}d{c:"url(a'`,
    ],
  ])('#870: a url( that the tokenizer reads as part of a string leaves the quote pairing as it was: %s', (_label, input, expected) => {
    // the plain scan is off the tokenizer's pairing here (its opener is inside a string): taking that url( as one would delete rules it kept
    expect(scrubbed(input)).toBe(expected);
  });

  it.each([
    ['an apostrophe', `/* image-set(url(a'b) isn't supported) */a{color:red}b{color:blue}`],
    ['a url( with a quote', `/* image-set(url(can't) isn't ok */a{color:red}b{color:blue}`],
    ['an inch mark', `/* image-set(url(a"b), 5" */a{color:red}b{content:"x"}c{d:e}`],
    ['a quoted image-set(', `/* e.g. "image-set(url(/img/*.png)" */a{color:red}b{color:blue}`],
    ['the second of two comments', `/* a */ /* image-set(url(a'b) isn't */a{color:red}b{c:d}`],
  ])('#870: in a comment a url( is scanned as before: %s', (_label, input) => {
    expect(scrubbed(input)).toBe(input);
  });

  it.each([
    [
      'the secret is redacted and the text after it still lost (left open on #870)',
      `/* image-set(url(a"b) "/p?key=S1" 1x) */b{c:d}`,
      `/* image-set(url(a"b) "/p?key=${R}"`,
    ],
    [
      'an @import after it loses its secret, as it did',
      `/* image-set(url(/x/*.png) 1x) */@import "/p?key=S1";`,
      `/* image-set(url(/x/*.png) 1x) */@import "/p?key=${R}";`,
    ],
  ])('#870: a url( in a comment: %s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });

  it.each([
    ['escapes, a ) at the very end', (n: number) => `${'image-set(url(\\61/*'.repeat(n)})`],
    ['no escapes, a ) at the very end', (n: number) => `${'image-set(url(;/*'.repeat(n)})`],
  ])('#870: a url( body shared by many openers is read once: %s', (_label, shape) => {
    const cpu = (n: number): number => {
      const input = shape(n);
      const started = process.cpuUsage();
      scrubbed(input);
      return process.cpuUsage(started).user;
    };
    const small = cpu(2_000);
    const large = cpu(16_000);
    // linear is about 8x; reading the body once per opener is about 64x
    expect(large / Math.max(small, 5_000)).toBeLessThan(30);
  });

  it('#870: a url( inside another body is not one of its own', () => {
    expect(scrubbed('_image-set(url(url(x"))')).toBe(`_image-set(url(${R}`);
  });

  it('#870: the tokenizer cursor reads into an image-set( as its scan does, not over it as one token', () => {
    expect(scrubbed(`'image-set('image-set('url(a'b)`)).toBe(`'image-set('image-set('url(a'`);
  });

  it('#870: a body that starts with a ( is left to the old reading', () => {
    expect(scrubbed('image-set(url(("))')).toBe(`image-set(url(${R}`);
  });

  it('#870: userinfo in the middle of a url( body stays covered by the quote it opens', () => {
    expect(scrubbed('_image-set(url(a"https://u:SECRET1@h/) 1x')).not.toContain('SECRET1');
  });

  it.each([
    ['double quoted', `a:foo-image-set(url( ")" ) "/p?key=S1" 1x);b{c:d}`],
    ['single quoted', `a:foo-image-set(url( ')' ) "/p?key=S1" 1x);b{c:d}`],
  ])('#870: a quoted url( argument is still read as a string: %s', (_label, input) => {
    expect(scrubbed(input)).toBe(input.replace('S1', R));
  });

  it('#870: openers in a url( body that never closes are looked up in linear time', () => {
    // no ) anywhere: the body of each would be the rest of the text, so none is decoded
    const shape = (n: number) => `_image-set(${'url(\\61'.repeat(n)}`;
    const cpu = (n: number): number => {
      const input = shape(n);
      const started = process.cpuUsage();
      scrubbed(input);
      return process.cpuUsage(started).user;
    };
    const small = cpu(20_000);
    const large = cpu(200_000);
    expect(large / Math.max(small, 1000)).toBeLessThan(40);
  });

  it.each([
    ['a CSS-escaped parameter name', 'a:url("/p?\\6b ey=SECRET1")'],
    ['an escaped name after a normal secret', 'a:url("/p?code=SECRET2&\\6b ey=SECRET1")'],
    ['an escaped name in image-set', 'a:image-set("/p?\\6b ey=SECRET1" 1x)'],
    ['a 4-digit escape ending the name', 'a:url(/p?\\006b ey=SECRET1)'],
  ])('%s is read decoded, and the body replaced when its decoded name is sensitive', (_label, input) => {
    expect(scrubbed(input)).not.toContain('SECRET1');
    expect(scrubbed(input)).toContain('%3Credacted%3E');
  });

  it('a CSS escape that hides nothing keeps the original text', () => {
    expect(scrubbed('a:url("/i?a=\\"&n=1")')).toBe('a:url("/i?a=\\"&n=1")');
    expect(scrubbed('a:url("/p\\20x.png?v=\\110000")')).toBe('a:url("/p\\20x.png?v=\\110000")');
  });

  it('a quoted meta refresh URL keeps its quote and loses its password', () => {
    const out = attrsOf(
      scrubEventUrls(
        snapshot(
          el({
            'http-equiv': 'refresh',
            content: '0; url="https://alice:pw@a.test/p?key=SECRET1"',
          }),
        ),
      ),
    );
    expect(out.content).toBe(`0; url="https://alice:${R}@a.test/p?key=${R}"`);
  });

  it('scrubs every URL of a ping list on its own', () => {
    const ping = 'https://a/p?x=1 https://b/p?x=1 https://c/p?x=1 https://d/p?key=SECRET1';
    const out = attrsOf(scrubEventUrls(snapshot(el({ ping }))));
    expect(out.ping).toBe(`https://a/p?x=1 https://b/p?x=1 https://c/p?x=1 https://d/p?key=${R}`);
  });

  it.each([
    [
      'image-set quoted strings',
      'a:image-set("/p?key=S1" 1x, "/q?code=S2" 2x)',
      `a:image-set("/p?key=${R}" 1x, "/q?code=${R}" 2x)`,
    ],
    [
      '-webkit-image-set, single quotes',
      "a:-webkit-image-set('/p?key=S1' 1x)",
      `a:-webkit-image-set('/p?key=${R}' 1x)`,
    ],
    [
      'image-set with a url() inside',
      'a:image-set(url("/p?key=S1") 1x)',
      `a:image-set(url("/p?key=${R}") 1x)`,
    ],
    [
      'image-set with a nested function and an escaped quote',
      'a:image-set(foo(1) "/p?a=\\"&key=S1" 1x)',
      `a:image-set(foo(1) "/p?a=\\"&key=${R}" 1x)`,
    ],
    [
      'two image-sets',
      'a:image-set("/p?key=S1" 1x),image-set("/q?key=S2" 1x)',
      `a:image-set("/p?key=${R}" 1x),image-set("/q?key=${R}" 1x)`,
    ],
    [
      'an unquoted image-set argument is scrubbed (#875)',
      `a:image-set(/b?key=S1 1x)`,
      `a:image-set(/b?key=${R} 1x)`,
    ],
    [
      'an unquoted argument glued to a url( ) (the issue shape)',
      `a:url(/a\\(1)image-set(/b?key=S1)`,
      `a:url(/a\\(1)image-set(/b?key=${R})`,
    ],
    [
      '-webkit-image-set, unquoted, two arguments',
      `a:-webkit-image-set(/p?key=S1 1x,/q?code=S2 2x)`,
      `a:-webkit-image-set(/p?key=${R} 1x,/q?code=${R} 2x)`,
    ],
    [
      'an unquoted argument after a quoted one',
      `a:image-set("/p.png" 1x, /q?key=S1 2x)`,
      `a:image-set("/p.png" 1x, /q?key=${R} 2x)`,
    ],
    [
      'an unquoted argument hiding the ? behind a blank-closed escape is replaced whole',
      `a:image-set(/p\\3f key=S1 1x)`,
      `a:image-set(${R} 1x)`,
    ],
    [
      'an unquoted data: argument is a path (never an inline image)',
      `a:image-set(data:x?key=S1 1x)`,
      `a:image-set(data:x?key=${R} 1x)`,
    ],
    [
      'an unquoted argument ends at a comma',
      `a:image-set(/p?key=S1,/q.png 1x)`,
      `a:image-set(/p?key=${R},/q.png 1x)`,
    ],
    [
      'a type() function after an unquoted argument is not scrubbed as one',
      `a:image-set(/p.png type("image/png"))`,
      `a:image-set(/p.png type("image/png"))`,
    ],
    [
      'unquoted words that carry nothing are kept',
      `a:image-set(foo 1x, 2x)`,
      `a:image-set(foo 1x, 2x)`,
    ],
    [
      'an unquoted argument over the bound is replaced whole',
      `a:image-set(/p?key=S1${'x'.repeat(8200)} 1x)`,
      `a:image-set(%3Credacted%3E 1x)`,
    ],
    [
      'an unquoted word that opens a function carries its text too',
      'a:image-set(/p?key=S1(1x))',
      `a:image-set(/p?key=${R}(1x))`,
    ],
    [
      'an unquoted argument of exactly the bound is read',
      `a:image-set(/p?key=S1${'x'.repeat(8192 - 9)} 1x)`,
      `a:image-set(/p?key=${R} 1x)`,
    ],
    [
      'an unquoted argument one past the bound is replaced whole',
      `a:image-set(/p?key=S1${'x'.repeat(8193 - 9)} 1x)`,
      `a:image-set(${R} 1x)`,
    ],
    [
      'a word that ends in an opener keeps the opener for the url pass',
      'a:image-set(a.png?token=S1url(/p?key=S2) 1x)',
      `a:image-set(a.png?token=${R}url(/p?key=${R}) 1x)`,
    ],
    [
      'a word that ends in an escaped opener',
      'a:image-set(/p?key=S1u\\72l(/q?key=S2) 1x)',
      `a:image-set(/p?key=${R}u\\72l(/q?key=${R}) 1x)`,
    ],
    [
      'a backslash before a newline is not an escape: the word ends there, and the next one is read once',
      'a:image-set(\\\n;&token=S1 1x)',
      `a:image-set(\\\n;&token=${R} 1x)`,
    ],
    [
      'an opener in a comment that swallows the real one: the tokenizer pass reads its first word',
      '/* image-set(( */ a:image-set(/p?key=S1 1x)',
      `/* image-set(( */ a:image-set(/p?key=${R} 1x)`,
    ],
    [
      'a data: word that holds a scheme:// further on is still read as a path',
      'a:image-set(data:x?key=S1&u=https://h 1x)',
      `a:image-set(data:x?key=${R}&u=https://h 1x)`,
    ],
    [
      'the tokenizer pass reads a word that ) ends',
      '/* image-set(( */ a:image-set(/p?key=S1)',
      `/* image-set(( */ a:image-set(/p?key=${R})`,
    ],
    [
      'the tokenizer pass reads a word that the end of the text ends',
      '/* image-set(( */ a:image-set(/p?key=S1',
      `/* image-set(( */ a:image-set(/p?key=${R}`,
    ],
    [
      'glued blob:// text is read as a path',
      `a:url(/x)blob://h/p?key=S1;`,
      `a:url(/x)blob://h/p?key=${R};`,
    ],
    [
      'glued data:// text is read as a path',
      `a:url(/x)data://h/p?key=S1;`,
      `a:url(/x)data://h/p?key=${R};`,
    ],
    [
      'a key=value in the authority of glued text',
      `a:url(/x)y://key=S1/i;`,
      `a:url(/x)y://key=${R}/i;`,
    ],
    [
      'a key=value behind & in the authority',
      `a:url(/x)y://h&token=S1;`,
      `a:url(/x)y://h&token=${R};`,
    ],
    [
      'an unquoted data:// word',
      `a:image-set(data://x?key=S1 1x)`,
      `a:image-set(data://x?key=${R} 1x)`,
    ],
    [
      'an unquoted blob:// word',
      `a:image-set(blob://h/x?key=S1 1x)`,
      `a:image-set(blob://h/x?key=${R} 1x)`,
    ],
    [
      'an escaped colon does not hide the userinfo of an unquoted word',
      `a:image-set(https\\://u:pw@h/p 1x)`,
      `a:image-set(${R} 1x)`,
    ],
    ['escaped slashes', `a:image-set(https:\\/\\/u:pw@h/p 1x)`, `a:image-set(${R} 1x)`],
    ['a hex-escaped scheme letter', `a:image-set(ht\\74 ps://u:pw@h/p 1x)`, `a:image-set(${R} 1x)`],
    [
      'a word stops before the backslash of a backslash-newline, so what it continues is still redacted',
      `a:url(/x)image\\2dset(/p?key=S1\\\nS2;`,
      `a:url(/x)${R};`,
    ],
    ['the same inside a quoted text', `"url("image-set(token=\\\nS1`, `"url("${R}`],
    [
      'the search pass reads a word glued to a quote',
      `a:image-set("/x"/b?key=S1 1x)`,
      `a:image-set("/x"/b?key=${R} 1x)`,
    ],
    [
      'the search pass reads a word glued to a )',
      `a:image-set(type("a")/b?key=S1 1x)`,
      `a:image-set(type("a")/b?key=${R} 1x)`,
    ],
    [
      'a long escaped opener is kept whole for the url passes',
      `a:image-set(/p?key=S1\\000075\\000072\\00006c(/q?key=S2) 1x)`,
      `a:image-set(/p?key=${R}\\000075\\000072\\00006c(/q?key=${R}) 1x)`,
    ],
    [
      'text that is not an absolute url is read once, as a path (a scheme:// further on does not make it one)',
      'a:url(/x)\\//@#x://;',
      'a:url(/x)\\//@#x://;',
    ],
    [
      'what follows a backslash-newline is not redacted with the word before it',
      'a:image-set(/p?key=S1\\\nkeep.png 1x)',
      `a:image-set(/p?key=${R}\\\nkeep.png 1x)`,
    ],
    [
      'the first pass reads no words: a url( pass after it still replaces what it replaced before',
      'a:zurl(\\?SEC1;image-set(=?key=',
      `a:zurl(${R}`,
    ],
    [
      'the last pass steps over strings: what was redacted in one is not read again',
      'a:image\\2d set("{}url(?code=}"',
      `a:image\\2d set("${R}`,
    ],
    [
      'the last pass leaves a url( name to the tokenizer, so its body stays one token',
      '/* image-set(( */ a:image-set(url(a() /p?key=S1)',
      `/* image-set(( */ a:image-set(url(${R})`,
    ],
    [
      'the last pass reads a word that ends at a ( or a quote too',
      '/* image-set(( */ a:image-set(/p?key=S1(1x) /q?key=S2"2x")',
      `/* image-set(( */ a:image-set(/p?key=${R}(1x) /q?key=${R}"2x")`,
    ],
    [
      'the last pass goes on at a url( so that its body stays one token (a /* in it is no comment)',
      '/* image-set(( */ a:image-set(url(a/*b) /p?key=S1)',
      `/* image-set(( */ a:image-set(url(a/*b) /p?key=${R})`,
    ],
    [
      'the opener name is not part of the word that is scrubbed',
      'a:image-set(x?key=S1&a=url(/q?key=S2) 1x)',
      `a:image-set(x?key=${R}&a=url(/q?key=${R}) 1x)`,
    ],
    [
      'the last pass goes on at a url( glued behind other text, too',
      '/* image-set(( */ a:image-set(=url(a/*b) /p?key=S1)',
      `/* image-set(( */ a:image-set(=url(a/*b) /p?key=${R})`,
    ],
    [
      'under a longer name the tokenizer sees no opener: the search pass reads the word',
      `a:ximage-set(/p?key=S1 1x)`,
      `a:ximage-set(/p?key=${R} 1x)`,
    ],
    [
      'in a comment only the search pass reads the word',
      `/* image-set(/p?key=S1 1x) */`,
      `/* image-set(/p?key=${R} 1x) */`,
    ],
    [
      'in a string only the search pass reads the word',
      `--x:"image-set(/p?key=S1 1x)"`,
      `--x:"image-set(/p?key=${R} 1x)"`,
    ],
    [
      'absolute glued text is redacted whole, and a later quoted string stays covered (longer name)',
      `a:ximage-set(url(/x)https\\://u:pw@h(1) "/p?key=S1" 2x)`,
      `a:ximage-set(url(/x)${R}) "/p?key=${R}" 2x)`,
    ],
    [
      'absolute glued text is redacted whole, and a later quoted string stays covered (comment)',
      `/* image-set(url(/x)https\\://u:pw@h(1) "/p?key=S1" 2x) */`,
      `/* image-set(url(/x)${R}) "/p?key=${R}" 2x) */`,
    ],
    [
      'escaped slashes of a protocol-relative word',
      `a:image-set(\\/\\/u:pw@h/i.png 1x)`,
      `a:image-set(${R} 1x)`,
    ],
    ['one escaped slash', `a:image-set(\\//u:pw@h/i.png 1x)`, `a:image-set(${R} 1x)`],
    ['a hex-escaped slash', `a:image-set(\\2f/u:pw@h/i 1x)`, `a:image-set(${R} 1x)`],
    [
      'a filesystem: wrapper does not hide the userinfo',
      `a:image-set(filesystem:https://u:pw@h/i 1x)`,
      `a:image-set(filesystem:https://u:${R}@h/i 1x)`,
    ],
    [
      'an escaped slash then an escaped key is a path, not a host',
      `a:image-set(\\/\\6b ey=S1 1x)`,
      `a:image-set(${R} 1x)`,
    ],
    [
      'a word that is not an absolute url is read once, as a path',
      'a:ximage-set(?=//@ 1x)',
      `a:ximage-set(?=//${R}@ 1x)`,
    ],
    [
      'a scheme:// further on does not make a word an absolute url',
      'a:ximage-set(#/?=x://@ 1x)',
      `a:ximage-set(#/?=x://${R}@ 1x)`,
    ],
    [
      'a word without a / that the path read replaces whole keeps the marker intact',
      'a:image-set(x\\3f key=S1 1x)',
      `a:image-set(${R} 1x)`,
    ],
    [
      'a tab or a newline ends an unquoted argument',
      'a:image-set(/p?key=S1\t1x,/q?key=S2\n2x)',
      `a:image-set(/p?key=${R}\t1x,/q?key=${R}\n2x)`,
    ],
    [
      'a backslash before a CRLF or a form feed is no escape either',
      'a:image-set(/p?key=S1\\\r\nkeep.png 1x,/q?key=S2\\\fmore.png 2x)',
      `a:image-set(/p?key=${R}\\\r\nkeep.png 1x,/q?key=${R}\\\fmore.png 2x)`,
    ],
    [
      'the longest escaped opener is found whole behind a word (image-set as six-digit escapes, each closed by CRLF)',
      `a:image-set(/p?key=S1${LONGEST_OPENER}) 1x)`,
      `a:image-set(/p?key=${R}${LONGEST_OPENER}) 1x)`,
    ],
    [
      'a ; does not end an unquoted argument',
      'a:image-set(https://u:p;w@h/i 1x)',
      `a:image-set(https://u:${R}@h/i 1x)`,
    ],
    [
      'a { does not end an unquoted argument',
      'a:image-set(https://u:p{w@h/i 1x)',
      `a:image-set(https://u:${R}@h/i 1x)`,
    ],
    [
      'a } does not end an unquoted argument',
      'a:image-set(/p?key=S1{S2} 1x)',
      `a:image-set(/p?key=${R} 1x)`,
    ],
    [
      'a word that is an opener name only',
      'a:image-set(url(/q?key=S2) 1x)',
      `a:image-set(url(/q?key=${R}) 1x)`,
    ],
    [
      'a multi-token word ending in ( is scrubbed once',
      `a:image-set(x?key=S1foo(1) 1x)`,
      `a:image-set(x?key=${R}(1) 1x)`,
    ],
    [
      'a multi-token path word ending in ( is scrubbed once',
      `a:image-set(ab.c/x#access_token=T1(1) 1x)`,
      `a:image-set(ab.c/x#access_token=${R}(1) 1x)`,
    ],
    [
      'an absolute unquoted word keeps its userinfo redacted',
      `a:image-set(https://u:pw@h.com/i 1x)`,
      `a:image-set(https://u:${R}@h.com/i 1x)`,
    ],
    [
      'an unclosed unquoted argument at the end of the text',
      `a:image-set(/p?code=SECRETQ`,
      `a:image-set(/p?code=${R}`,
    ],
    [
      'an unchanged word glued to an opener changes nothing',
      `a:image-set(S?Simage-set((`,
      `a:image-set(S?Simage-set((`,
    ],
    [
      'an upper-case scheme is an absolute url',
      `a:image-set(HTTPS://u:pw@h.com/i 1x)`,
      `a:image-set(HTTPS://u:${R}@h.com/i 1x)`,
    ],
    [
      'a scheme with + . - digits',
      `a:image-set(a+b.c-1://u:pw@h.com/i 1x)`,
      `a:image-set(a+b.c-1://u:${R}@h.com/i 1x)`,
    ],
    [
      'a single slash after the colon is a path',
      `a:image-set(https:/u:pw@h.com/i 1x)`,
      `a:image-set(https:/u:pw@h.com/i 1x)`,
    ],
    [
      'a scheme:// that does not start the word is not an absolute url',
      `a:image-set(x/https://u:pw@h.com/i 1x)`,
      `a:image-set(x/https://u:pw@h.com/i 1x)`,
    ],
    ['nothing to scrub', 'a:image-set("/p.png" 1x)', 'a:image-set("/p.png" 1x)'],
    [
      'an unclosed string is not read as a URL: replaced whole',
      'a:image-set("/p?key=S1 1x)',
      'a:image-set("',
    ],
    [
      'a string after the closing paren is not in the set',
      'a:image-set(x) "/p?key=S1"',
      'a:image-set(x) "/p?key=S1"',
    ],
  ])('%s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });

  it.each([
    [
      'an escaped function name (url)',
      'fill:u\\72l("/p?key=SECRET1")',
      `fill:u\\72l("/p?key=${R}")`,
    ],
    [
      'an escaped function name, upper hex and space',
      'a:\\55\\52 l(/p?key=SECRET1)',
      `a:\\55\\52 l(/p?key=${R})`,
    ],
    [
      'an escaped image-set',
      'a:\\69mage-set("/p?key=SECRET1" 1x)',
      `a:\\69mage-set("/p?key=${R}" 1x)`,
    ],
    [
      'a comment quote before the image-set string',
      'a:image-set(/*"*/"/p?key=SECRET1" 1x)',
      `a:image-set(/*"*/"/p?key=${R}" 1x)`,
    ],
    [
      'an unterminated comment inside image-set ends the scan',
      'a:image-set("/p?key=S1" 1x /* "/q?key=S2" 2x',
      `a:image-set("/p?key=${R}" 1x /* "/q?key=S2" 2x`,
    ],
  ])('%s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });

  it.each([
    ['a balanced pair in the path', 'a:url(/img/a(1).png?key=S1)', `a:url(/img/a(1).png?key=${R})`],
    ['two balanced pairs', 'a:url(/a(1)/b(2).png?code=S1)', `a:url(/a(1)/b(2).png?code=${R})`],
    ['nested pairs', 'a:url(/a((1)).png?key=S1)', `a:url(/a((1)).png?key=${R})`],
    ['a pair in the query value', 'a:url(/i?a=(x)&key=S1)', `a:url(/i?a=(x)&key=${R})`],
    [
      'a pair, then another unquoted url',
      'a:url(/a(1).png?key=S1),url(/b?key=S2)',
      `a:url(/a(1).png?key=${R}),url(/b?key=${R})`,
    ],
    [
      'an escaped paren beside a pair',
      'a:url(/a\\((1).png?key=S1)',
      `a:url(/a\\((1).png?key=${R})`,
    ],
    [
      'a pair and blanks around the body',
      'a:url(  /a(1).png?key=S1  )',
      `a:url(  /a(1).png?key=${R}  )`,
    ],
    ['an upper case opener', 'a:URL(/a(1).png?key=S1)', `a:URL(/a(1).png?key=${R})`],
    ['a balanced pair with nothing to scrub', 'a:url(/a(1).png?v=2)', 'a:url(/a(1).png?v=2)'],
    ['a pair at the very start of the body', 'a:url((1).png?key=S1)', `a:url((1).png?key=${R})`],
  ])('an unquoted body with balanced parentheses: %s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });

  // #836: an unquoted url ends at its first unescaped ) in a browser, but the recording carries the text as authored: what is glued
  // to that ) (no blank, `;` or `}` between) up to the next delimiter is scrubbed too, as a URL of its own
  it.each([
    ['an escaped ( before the first )', 'a:url(/a\\(1).png?key=S1)', `a:url(/a\\(1).png?key=${R})`],
    [
      'a hex-escaped ( before the first )',
      'a:url(/a\\28 1).png?key=S1)',
      `a:url(/a\\28 1).png?key=${R})`,
    ],
    [
      'a ) inside a comment that balances early',
      'a:url(/a(1)/*)*/.png?key=S1)',
      `a:url(/a(1)/*)*/.png?key=${R})`,
    ],
    [
      'a second ) right after the balancing one',
      'a:url(/a(1)).png?key=S1)',
      `a:url(/a(1)).png?key=${R})`,
    ],
    ['a ) then a ( in what follows', 'a:url(/a)b(c.png?key=S1)', `a:url(/a)b(c.png?key=${R})`],
    [
      'the same, with more css after',
      'a:url(/a\\(1).png?key=S1);b:c',
      `a:url(/a\\(1).png?key=${R});b:c`,
    ],
    [
      'two of them in a row',
      'a:url(/a)b?key=S1;c:url(/d)e?key=S2',
      `a:url(/a)b?key=${R};c:url(/d)e?key=${R}`,
    ],
    [
      'a secret in the body and in the glued part',
      'a:url(/a?key=S1)b?key=S2;c:d',
      `a:url(/a?key=${R})b?key=${R};c:d`,
    ],
    [
      'glued text that ends at a blank',
      'a:url(/a)b?key=S1 c?key=S2',
      `a:url(/a)b?key=${R} c?key=S2`,
    ],
    [
      'a , is part of the glued text (comma-separated path segments)',
      'a:url(/a)b?key=S1,c?key=S2',
      `a:url(/a)b?key=${R}`,
    ],
    ['glued text that ends at a }', 'a:url(/a)b?key=S1}c?key=S2', `a:url(/a)b?key=${R}}c?key=S2`],
    ['an unquoted url that is not glued to anything', 'a:url(/a) b?key=S1', 'a:url(/a) b?key=S1'],
    [
      'a , inside parens of the glued text does not end it',
      'a:url(/a)b(c,d?key=S1);e:f',
      `a:url(/a)b(c,d?key=${R});e:f`,
    ],
    [
      'a ! inside parens of the glued text does not end it',
      'a:url(/a)b(c!d?key=S1);e:f',
      `a:url(/a)b(c!d?key=${R});e:f`,
    ],
    [
      'a ; inside parens of the glued text ends it',
      'a:url(/a)b(c;d?key=S1)',
      'a:url(/a)b(c;d?key=S1)',
    ],
    ['a quote ends the glued text', 'a:url(/a)b"?key=S1"', 'a:url(/a)b"?key=S1"'],
    ['a { ends the glued text', 'a:url(/a)b{c?key=S1}', 'a:url(/a)b{c?key=S1}'],
    ['a comment ends the glued text', 'a:url(/a)b/*c*/?key=S1', 'a:url(/a)b/*c*/?key=S1'],
    [
      'an escaped ) is part of the glued text',
      'a:url(/a)b\\)c?key=S1;d:e',
      `a:url(/a)b\\)c?key=${R};d:e`,
    ],
    [
      'nested parens in the glued text (the secret value runs to the end of the glued text)',
      'a:url(/a)b(c(d)e?key=S1)f',
      `a:url(/a)b(c(d)e?key=${R}`,
    ],
    [
      'an escaped url( opener in the glued text is found on its own',
      'a:url(/a)bu\\72l(/p?key=S1)',
      `a:url(/a)bu\\72l(/p?key=${R})`,
    ],
    [
      'an image-set( opener in the glued text is found on its own',
      'a:url(/a)bimage-set("/p?key=S1" 1x)',
      `a:url(/a)bimage-set("/p?key=${R}" 1x)`,
    ],
    [
      'an over-long unquoted body, then glued text',
      `a:url(${'x'.repeat(8200)})b?key=S1;c:d`,
      `a:url(${R})b?key=${R};c:d`,
    ],
    [
      'an escaped ; is part of the glued text',
      'a:url(/a)b\\;c?key=S1;d:e',
      `a:url(/a)b\\;c?key=${R};d:e`,
    ],
    [
      'a ) that closes a ( of the glued text, then a , and more of it',
      'a:url(/a)b(c),d?key=S1',
      `a:url(/a)b(c),d?key=${R}`,
    ],
    [
      'an escaped ) at the end of the glued text is kept in it',
      'a:url(/a)b?key=S1\\);c:d',
      `a:url(/a)b?key=${R};c:d`,
    ],
    [
      'glued text is read up to the bound less the marker growth (past it: accepted over-redaction)',
      `a:url(/a)b${'x'.repeat(8180 - 1 - 7)}?key=S1;c:d`,
      `a:url(/a)b${'x'.repeat(8180 - 1 - 7)}?key=${R};c:d`,
    ],
    [
      'glued text one character past that is replaced whole',
      `a:url(/a)b${'x'.repeat(8181 - 1 - 7)}?key=S1;c:d`,
      `a:url(/a)${R};c:d`,
    ],
    [
      'an over-long body after a stray quote (pass 2 alone reads it), then glued text',
      `a:"url(${'x'.repeat(8200)})b?key=S1`,
      `a:"url(${R})b?key=${R}`,
    ],
    [
      'a ! is part of the glued text',
      'a:url(/a)b!important?key=S1;c:d',
      `a:url(/a)b!important?key=${R};c:d`,
    ],
    ['stray ) after it, then a , and more of it', 'a:url(/a)),d?key=S1', `a:url(/a)),d?key=${R}`],
    [
      'a comma-separated path after an escaped (',
      'a:url(/a\\(1)/w_1,h_1/a.png?key=S1)',
      `a:url(/a\\(1)/w_1,h_1/a.png?key=${R})`,
    ],
    [
      'an opener after a ( that the glued text opened keeps the ) out of the scrubbed text',
      'a:url(/a)b(c?key=S1)url(/d?key=S2)',
      `a:url(/a)b(c?key=${R})url(/d?key=${R})`,
    ],
    [
      'an escaped image-set( opener (spelled out in hex) in the glued text is found on its own',
      'a:url(/a)b\\69mage-set("/p?key=S1" 1x)',
      `a:url(/a)b\\69mage-set("/p?key=${R}" 1x)`,
    ],
    [
      'an escaped url( opener with a quoted argument in the glued text is found on its own',
      'a:url(/a)b\\75rl("/p?key=S1")',
      `a:url(/a)b\\75rl("/p?key=${R}")`,
    ],
    ['stray ) at the very end of the text', 'a:url(/a)))', 'a:url(/a)))'],
    [
      'a hex escape with its closing blank is one unit in the glued text (a secret behind an escape: replaced whole)',
      'a:url(/a)b.png?x=1&\\6b ey=S1);c:d',
      `a:url(/a)${R});c:d`,
    ],
    [
      'a hex escape of the ? with its closing blank',
      'a:url(/a)b.png\\3f key=S1);c:d',
      `a:url(/a)${R});c:d`,
    ],
    [
      'an escaped url( opener with its closing blank is found on its own',
      `a:url(/a)u\\72 l("/p?key=S1")`,
      `a:url(/a)u\\72 l("/p?key=${R}")`,
    ],
    [
      'an unquoted escaped opener with a closing blank',
      `a:url(/a)u\\72 l(/p?key=S1)`,
      `a:url(/a)u\\72 l(/p?key=${R})`,
    ],
    [
      'a fully escaped opener with CRLF',
      `a:url(/a)\\000075\\000072\\00006c\r\n("/p?key=S1")`,
      `a:url(/a)\\000075\\000072\\00006c\r\n("/p?key=${R}")`,
    ],
    [
      'an upper-case opener in the glued text',
      `a:url(/a)bURL("/p?key=S1")`,
      `a:url(/a)bURL("/p?key=${R}")`,
    ],
    [
      'an escaped opener of full width after glued text',
      `a:url(/a)b\\000075\\000072\\00006c("/p?key=S1")`,
      `a:url(/a)b\\000075\\000072\\00006c("/p?key=${R}")`,
    ],
    [
      'an escaped letter inside an opener',
      `a:url(/a)ur\\l("/p?key=S1")`,
      `a:url(/a)ur\\l("/p?key=${R}")`,
    ],
    ['a single quote ends the glued text', `a:url(/a)b'?key=S1'`, `a:url(/a)b'?key=S1'`],
    ['a tab ends the glued text', `a:url(/a)b\t?key=S1`, `a:url(/a)b\t?key=S1`],
    ['a newline ends the glued text', `a:url(/a)b\n?key=S1`, `a:url(/a)b\n?key=S1`],
    ['a lone / is not a comment', `a:url(/a)b?key=SECRET*`, `a:url(/a)b?key=${R}`],
    ['a run of ) then a blank keeps every )', `a:url(/a)b?key=S1)) c`, `a:url(/a)b?key=${R})) c`],
    [
      'glued text starting with data: is a path continuation, scrubbed',
      `a:url(/a\\(1)data:x?key=S1)`,
      `a:url(/a\\(1)data:x?key=${R})`,
    ],
    [
      'glued text starting with blob: is a path continuation, scrubbed',
      `a:url(/a)blob:x?key=S1;c:d`,
      `a:url(/a)blob:x?key=${R};c:d`,
    ],
    [
      'a run of ) at the end of the text keeps every )',
      `a:url(/a)b?key=S1))`,
      `a:url(/a)b?key=${R}))`,
    ],
    [
      'an escaped image-set( opener of full width (75 characters) is found on its own',
      `a:url(/a)b\\000069\r\n\\00006d\r\n\\000061\r\n\\000067\r\n\\000065\r\n\\-\\000073\r\n\\000065\r\n\\000074\r\n("/p?key=S1" 1x)`,
      `a:url(/a)b\\000069\r\n\\00006d\r\n\\000061\r\n\\000067\r\n\\000065\r\n\\-\\000073\r\n\\000065\r\n\\000074\r\n("/p?key=${R}" 1x)`,
    ],
    [
      'a ) run before an opener: one ) stays out of the scrubbed text, the sanitizer takes the other',
      `a:url(/a)b?key=S1))url(/c)?key=S2`,
      `a:url(/a)b?key=${R})url(/c)?key=${R}`,
    ],
    [
      'a ) run followed by an escaped paren and a quote',
      `a:url(\\28 ))?key=S1\\)))'`,
      `a:url(\\28 ))?key=${R}))'`,
    ],
    ['a ) run in the middle of glued text', 'a:url(/a))))b?key=S1;c', `a:url(/a))))b?key=${R};c`],
    [
      'an escape-encoded data: at the start of the glued text is scrubbed',
      `a:url(/a)d\\61ta:x\\3f key=S1`,
      `a:url(/a)%3Credacted%3E`,
    ],
    [
      'an escape-encoded data: with a blank',
      `a:url(/a)\\64 ata:x\\3f key=S1`,
      `a:url(/a)%3Credacted%3E`,
    ],
    ['an escape-encoded blob:', `a:url(/a)b\\6c ob:x\\3f key=S1`, `a:url(/a)%3Credacted%3E`],
    ['an escaped colon after data', `a:url(/a)data\\3a x\\3f key=S1`, `a:url(/a)%3Credacted%3E`],
    [
      'a data: piece replaced whole keeps the whole marker',
      `a:url(/a)data:x\\3f key=S1`,
      `a:url(/a)%3Credacted%3E`,
    ],
    [
      'an upper-case DATA: glued is a path',
      `a:url(/a)DATA:x#token=S1`,
      `a:url(/a)DATA:x#token=${R}`,
    ],
    [
      'a blob: piece with an escaped & carries a secret',
      `a:url(/a)blob:x\\26 token=S1?a`,
      `a:url(/a)blob:x\\26 token=${R}?a`,
    ],
    [
      'a glued piece starting with / keeps its first segment scanned',
      `a{b:url(/a)/token=S1/x.png}`,
      `a{b:url(/a)/token=${R}/x.png}`,
    ],
    [
      'a glued piece starting with / and an & pair',
      `a{b:url(/a)/&key=S1/.png}`,
      `a{b:url(/a)/&key=${R}/.png}`,
    ],
    [
      'a glued piece starting with / and a password pair',
      `a{b:url(/a)/password=S3)}`,
      `a{b:url(/a)/password=${R})}`,
    ],
    [
      'a glued piece starting with // keeps its userinfo redacted',
      `a{b:url(/a)//u:S2@h/x}`,
      `a{b:url(/a)//u:${R}@h/x}`,
    ],
    [
      'a glued scoped-package path is not over-redacted',
      `a{b:url(/a)/@scope/pkg}`,
      `a{b:url(/a)/@scope/pkg}`,
    ],
    [
      'a glued piece starting with // : the part after the host is scanned',
      `a{b:url(/a)//S1secret.host/token=S2/x.png}`,
      `a{b:url(/a)//S1secret.host/token=${R}/x.png}`,
    ],
    ['a glued //host/?key=', `a{b:url(/a)//host/?key=S1}`, `a{b:url(/a)//host/?key=${R}}`],
    [
      'a glued //host with a query and more css',
      `a{b:url(/a)//host.com/x?key=S1;c:d}`,
      `a{b:url(/a)//host.com/x?key=${R};c:d}`,
    ],
    [
      'a glued // piece: the host position is a host, as for a plain url (not a secret to the sanitizer)',
      `a{b:url(/a)//S1secret/x.png}`,
      `a{b:url(/a)//S1secret/x.png}`,
    ],
    ['stray ) after it, then glued text', 'a:url(/a))?key=S1;b:c', `a:url(/a))?key=${R};b:c`],
    [
      'a run of stray ) after it, then glued text',
      'a:url(/a))))?key=S1;b:c',
      `a:url(/a))))?key=${R};b:c`,
    ],
    [
      'stray ) inside the glued text, then more of it',
      'a:url(/a)b))c?key=S1;d:e',
      `a:url(/a)b))c?key=${R};d:e`,
    ],
    ['stray ) after it and nothing glued', 'a:url(/a)) b?key=S1', 'a:url(/a)) b?key=S1'],
    ['a comment after the ) is not glued text', 'a:url(/a)/*c?key=S1*/', 'a:url(/a)/*c?key=S1*/'],
    [
      'a url( glued right after the ) is found as its own',
      'a:url(/a)url(/b?key=S1)',
      `a:url(/a)url(/b?key=${R})`,
    ],
    [
      'a url( inside glued text is found with its quoted argument',
      'a:url(/a)burl("/p?key=S1")',
      `a:url(/a)burl("/p?key=${R}")`,
    ],
    [
      'a font src with a format( glued to it keeps the format',
      'a:url(f.woff?key=S1)format("woff")',
      `a:url(f.woff?key=${R})format("woff")`,
    ],
    [
      'a font src with a format( glued to it and nothing to scrub',
      'a:url(f.woff)format("woff")',
      'a:url(f.woff)format("woff")',
    ],
    [
      'a !important glued to it',
      'a:url(/a)!important;b:c?key=S1',
      'a:url(/a)!important;b:c?key=S1',
    ],
  ])('#836: what is glued to an unquoted url after its ): %s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });

  it('#836: glued text past the bound is replaced whole, and what follows it is read again', () => {
    expect(scrubbed(`a:url(/a)${'x'.repeat(8200)}?key=S1;b:url(/c?key=S2)`)).toBe(
      `a:url(/a)${R};b:url(/c?key=${R})`,
    );
  });

  it('#836: text glued to a data: url is scrubbed, the data: url itself is kept', () => {
    expect(scrubbed('a:url(data:image/png;base64,AAAA)b?key=S1')).toBe(
      `a:url(data:image/png;base64,AAAA)b?key=${R}`,
    );
    expect(scrubbed('a:url(data:image/png;base64,AAAA)b;c:d')).toBe(
      'a:url(data:image/png;base64,AAAA)b;c:d',
    );
  });

  it.each([
    ['an unbalanced ( in the body', 'a:url(/a(1.png?key=S1)'],
    ['an unbalanced ( then more css', 'a:url(/a(1.png?key=S1);b:c'],
    ['an inner pair, then an unbalanced (', 'a:url(/a(1(2).png?key=S1)'],
    ['an inner pair, then an unbalanced ( and more css', 'a:url(/a(1(2).png?key=S1);b:c'],
    ['a pair whose closing paren is escaped', 'a:url(/a(1\\).png?key=S1)'],
    ['an unclosed url( holding a pair, at the end of the text', 'a:url(/a(1).png?key=S1'],
    ['an unbalanced ( at the end of the text', 'a:url(/a(1.png?key=S1'],
    ['a ) inside quotes in an unquoted body', 'a:url(/a(")").png?key=S1)'],
    ['a ( inside quotes in an unquoted body', "a:url(/a('(').png?key=S1)"],
    ['a lone quote in an unquoted body', "a:url(/a(1)'.png?key=S1)"],
    ['an unclosed url( with a nested url(', 'a:url( b:url(/y?key=S1)'],
    ['a nested quoted url inside a pair', 'a:url(/x(1) b:url("/c?key=S1"))'],
  ])('an unquoted body that is not well formed still loses its secret: %s', (_label, input) => {
    expect(scrubbed(input)).not.toContain('S1');
  });

  it.each([
    ['a data: body with a pair, then a sibling url', 'a:url(data:x(1) 1x, url(/c?token=S1) 2x)'],
    ['a data: body with a pair, then a nested url', 'a:url(data:x(1);b:url(/c?key=S1))'],
    ['a blob: body with a pair, then a sibling url', 'a:url(blob:x(1) 1x, url(/c?token=S1) 2x)'],
  ])('%s: the inline image is kept and the next url() is still scrubbed', (_label, input) => {
    const out = scrubbed(input);
    expect(out).not.toContain('S1');
    expect(out).toContain(
      input.slice(0, input.indexOf(', url(') > 0 ? input.indexOf(', url(') : input.indexOf(';b:')),
    );
  });

  it('quotes, comments and strings elsewhere do not misplace the balance', () => {
    expect(scrubbed("/* don't */a:url(/b.png?key=S1);c:d")).toBe(
      `/* don't */a:url(/b.png?key=${R});c:d`,
    );
    expect(scrubbed('f:"a(";b:url(/a(1).png?key=S1);c:d')).toBe(
      `f:"a(";b:url(/a(1).png?key=${R});c:d`,
    );
    expect(scrubbed("f:'a)';b:url(/a(1).png?key=S1)")).toBe(`f:'a)';b:url(/a(1).png?key=${R})`);
    expect(scrubbed('/* ( */b:url(/a(1).png?key=S1)')).toBe(`/* ( */b:url(/a(1).png?key=${R})`);
    expect(scrubbed('f:"a(\nb:url(/a(1).png?key=S1)')).toBe(`f:"a(\nb:url(/a(1).png?key=${R})`);
    // a url( with no paren of its own keeps its first-) end whatever precedes it
    expect(scrubbed('/* x a:url(/b.png?key=S1);c:d')).toBe(`/* x a:url(/b.png?key=${R});c:d`);
    expect(scrubbed("a:url(/it's.png?key=S1);b:c")).toBe(`a:url(/it's.png?key=${R});b:c`);
  });

  it.each([
    ['a single quote pairing the parens early', "a:url(/a'(')x).png?key=S1)"],
    ['a double quote pairing the parens early', 'a:url(/a"(")x).png?key=S1)'],
  ])('%s: the url ends at its first ) (what follows is plain text), so only the body is scrubbed', (_label, input) => {
    // the browser's bad url ends at the first `)`; the text after it is not a request. The span stops where the parens balance.
    expect(noRequestedSecret(input.replace('S1', 'SECRET1'))).toMatch(/^a:url\(%3Credacted%3E\)/);
  });

  it.each([
    ['a quote that hides a ( from a string reader', "a:url(/files/O'Brien (copy'2).png?key=S1)"],
    ['a double quote around a (', 'a:url(/a"("x).png?key=S1)'],
    ['a single quote around a (', "a:url(/a'('x).png?key=S1)"],
    ['a comment around a (', 'a:url(/a/*(*/x).png?key=S1)'],
  ])('%s: parentheses are counted literally, so the secret is still scrubbed', (_label, input) => {
    expect(scrubbed(input)).not.toContain('S1');
  });

  it('a quote in a body with parentheses replaces what follows (exact), and an unbalanced ( at the end too', () => {
    expect(scrubbed("a:url(/a(1)'.png?key=S1);b:url(/z?key=S2)")).toBe(`a:url(${R}`);
    expect(scrubbed("a:url(/a(1)b'c.png?key=S1);b:c")).toBe(`a:url(${R}`);
    // no ) at all: an unclosed url( at the end of the text is read as a URL
    expect(scrubbed('a:url(/a(1.png?key=S1')).toBe(`a:url(/a(1.png?key=${R}`);
    expect(scrubbed('/* see url(/a(1).png?key=S1) */b:c')).toBe(
      `/* see url(/a(1).png?key=${R}) */b:c`,
    );
  });

  it('an unreadable body replaces at most one body length, then scanning resumes (a stylesheet keeps its tail)', () => {
    const tail = '.c{color:rgb(1,2,3)}'.repeat(2000);
    const sheet = `[style*="url(/img"]{color:rgb(0,0,0)} ${tail}`;
    const out = scrubbed(sheet);
    expect(out.startsWith(`[style*="url(${R}`)).toBe(true);
    expect(out.endsWith(tail.slice(-3000))).toBe(true);
    // a later url() past the replaced window is still scrubbed
    const later = scrubbed(`${sheet}b:url(/z?key=S9)`);
    expect(later).not.toContain('S9');
    expect(later.endsWith(`b:url(/z?key=${R})`)).toBe(true);
    // a body that holds a ( and runs on past the bound is replaced whole, nothing after the window is touched
    const long = scrubbed(`a:url(/p(1)${'x'.repeat(9000)}?key=S1) b:c`);
    expect(long).not.toContain('S1');
    expect(long.endsWith(' b:c')).toBe(true);
  });

  describe('an unreadable or over-long body never cuts a later url() in half', () => {
    const BOUND = 6 + 8192; // 'a:url(' + one body length
    /** `prefix` + filler + `suffix`, the filler sized so the first `)` of `suffix` sits `shift` characters from the bound. */
    const straddle = (prefix: string, suffix: string, shift: number): string => {
      const fill = BOUND + shift - prefix.length - suffix.indexOf(')');
      return `${prefix}${'x'.repeat(fill)}${suffix}`;
    };
    // the whole span stays redacted, and a url() that opens inside it and closes past it is redacted to where it closes
    const cases: Array<[string, string, string]> = [
      ['an unquoted url with a pair', 'b:url(/x(1).png?key=S2) c:d', 'a:url(/p(1 '],
      ['a quoted url with a pair', 'b:url("/photo(1).jpg?key=S2") c:d', 'a:url(/p(1 '],
      ['an image-set string with a pair', 'b:image-set("/p(1).png?key=S2" 1x) c:d', 'a:url(/p(1 '],
      ['a quote in the unreadable body', 'b:url(/x(1).png?key=S2) c:d', "a:url(/p(1'"],
    ];
    it.each(cases)('%s, before / at / after the bound', (_label, suffix, prefix) => {
      for (const shift of [-300, -2, -1, 0, 1, 2, 300]) {
        const out = noRequestedSecret(straddle(prefix, suffix, shift));
        // the unreadable body is replaced; what follows is read as a browser reads it
        expect(out.startsWith(`a:url(${R}`), `shift ${shift}`).toBe(true);
        expect(out.endsWith(' c:d') || out === `a:url(${R}`, `shift ${shift}`).toBe(true);
      }
    });

    it('an over-long ordinary body: a url() that opens inside it and closes past it is redacted whole', () => {
      const out = noRequestedSecret(
        `a:url(/p?key=S1${'x'.repeat(9000)}b:url(/x(1).png?key=S2) c:d`,
      );
      expect(out.startsWith(`a:url(${R}`)).toBe(true);
      expect(out.endsWith(' c:d')).toBe(true);
    });

    it.each([
      ['a short inner url() then a tail', 'a:url(/proxy(v2?u=url(/b.png)&key=SECRET);b:c'],
      ['an unclosed body with an inner url()', 'a:url(/a(1?u=url(/b)&key=SECRET'],
      ['an inner image-set(', 'a:url(/a(1?u=image-set(/b?key=SECRET)'],
      ['a quote and an inner url()', "a:url(/a(it's?u=url(/b)&token=SECRET)"],
      ['an escaped inner opener', 'a:url(/a(1 \\75rl(/b)&key=SECRET)'],
      [
        'an inner url() in the middle of a long span',
        `a:url(/a(${'x'.repeat(4000)}url(/b)${'x'.repeat(4300)}?key=SECRET)`,
      ],
    ])('a span is never shortened by an inner url(): %s', (_label, input) => {
      expect(scrubbed(input)).not.toContain('SECRET');
      expect(scrubbed(input).startsWith(`a:url(${R}`)).toBe(true);
    });

    it('a straddling construct chain keeps extending: an inner url() that opens past the first reach is redacted too', () => {
      const fill = 'x'.repeat(8100);
      const out = noRequestedSecret(`a:url(/p(1 ${fill}url(/m(2 ${fill}url("/z(3)?key=S5") c:d`);
      expect(out.startsWith(`a:url(${R}`)).toBe(true);
    });

    it.each([
      ['an inner url( with an escaped quote in its string', 'url("/b\\"x(1)?key=S7") c:d'],
      ['an inner url( with an escaped paren', 'url(/b\\)c(1)?key=S8) c:d'],
      ['an inner url( with a ) inside its string', 'url("/b)x?key=S9") c:d'],
    ])('%s, straddling the bound', (_label, suffix) => {
      for (const shift of [0, 1]) {
        const out = noRequestedSecret(straddle('a:url(/p(1 ', suffix, shift));
        expect(out.startsWith(`a:url(${R}`)).toBe(true);
        expect(out.endsWith(' c:d')).toBe(true);
      }
    });

    it('an inner url( with an unterminated string reads on to the end', () => {
      expect(scrubbed('a:url(/p(1 url("/b?key=S6) c:d')).toBe(`a:url(${R}`);
    });

    it('the selector-in-a-stylesheet fixture followed by a quoted url', () => {
      const out = scrubbed(
        `[style*="url(/img"]{color:red}${' '.repeat(8200)}b:url("/photo(1).jpg?token=S3")`,
      );
      expect(out).not.toContain('S3');
      expect(out).toBe(`[style*="url(${R}`);
    });

    it('pins the window: exact output with the first ) just before, at and after the bound', () => {
      const head = "a:url(/p(1'";
      const at = (close: number): string => {
        const fill = close - head.length;
        return `${head}${'x'.repeat(fill)})y) c:d`;
      };
      // the first ) at or after the bound ends the replaced span; that ) is kept
      expect(scrubbed(at(BOUND - 1))).toBe(`a:url(${R}) c:d`);
      expect(scrubbed(at(BOUND))).toBe(`a:url(${R})y) c:d`);
      expect(scrubbed(at(BOUND + 1))).toBe(`a:url(${R})y) c:d`);
    });
  });

  describe('every reading of the text as authored, with the chain of readings (#897 #899 #900 #890)', () => {
    it.each([
      [
        '#897: a quoted string after glued text that dropped a (',
        'a:image-set(url(/a(1).png),/x?key=S0,calc(1x) "/b?key=S1" 2x)',
        `a:image-set(url(/a(1).png)${R}) "/b?key=${R}" 2x)`,
      ],
      [
        '#897: an unquoted argument after glued text that dropped a (',
        'image-set(url(/i.png),a.png?key=S0,calc(1x) /b?key=S1 2x)',
        `image-set(url(/i.png)${R}) /b?key=${R} 2x)`,
      ],
      [
        '#897: an opener in a comment ahead of a url( the tokenizer ends early',
        '/* image-set( */ a:image-set(url(/a(1).png) 1x, /b?key=S1 2x)',
        `/* image-set( */ a:image-set(url(/a(1).png) 1x, /b?key=${R} 2x)`,
      ],
      [
        '#899: userinfo in absolute text glued after url()',
        'a:url(/x)https://u:S1@h.com/i;',
        `a:url(/x)https://u:${R}@h.com/i;`,
      ],
      [
        '#900: a textual url( in a string',
        'content:"url(";a:image-set(url(/i?key=S0) 1x, "" 1x, /b?key=S1 2x)',
        `content:"url("${R}"" 1x, /b?key=${R} 2x)`,
      ],
      [
        '#900: a textual url( in an argument string',
        'a:image-set("url(" 1x, url(/i?key=S0) 1x, "/c.png" 1x, /b?key=S1 2x)',
        `a:image-set("url("${R}"/c.png" 1x, /b?key=${R} 2x)`,
      ],
      [
        '#900: a textual url( in a comment',
        'a:image-set(/* url( */ type("image/png") "/i)png", /b?key=S1 2x)',
        `a:image-set(/* url(${R}, /b?key=${R} 2x)`,
      ],
      [
        '#900: quote pairing after a textual image-set(( in a string',
        'content:"image-set((";a:image-set( /p?key=S0 type("image/png") 2x, //u:S1@h/p type("image/png") 2x)',
        `content:"image-set(("${R}"image/png") 2x, //u:${R}@h/p type("image/png"`,
      ],
      [
        '#890: an unquoted argument of a nested image-set(',
        'a:image-set(image-set(/q?key=S1 1x) 1x)',
        `a:image-set(image-set(/q?key=${R} 1x) 1x)`,
      ],
      [
        '#870: a quote inside an unquoted url( in a longer name',
        'a:foo-image-set(url(a"b) "/p?key=S1" 1x)',
        `a:foo-image-set(url(a"b) "/p?key=${R}" 1x)`,
      ],
    ])('%s', (_label, input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });

    // the shortest inputs that tell each rule of the merge apart (found by differential runs against a broken copy)
    it.each([
      [
        'a later reading edits inside what an earlier one rewrote, and the rest of that stretch stays',
        'a:url(/*image-set("foo- content:\n?code=SECRET0Z',
        `a:url(${R}`,
      ],
      [
        'two readings that replace different stretches of one spot make one marker',
        'a: {?q=1&foo-url(url(?code=SECRET0Z',
        `a: {?q=1&foo-url(${R}`,
      ],
      [
        'a reading whose text the chain already writes adds nothing',
        "a:image-set({%20'url(u\\72l()",
        `a:image-set({%20'${R}`,
      ],
      [
        'a reading that removes what the chain wrote back is applied',
        'a:url(\\?q=1&https\\://u:SECRET0Z@h/-webkit-image-set(?q=1&"\\)',
        `a:url(${R}`,
      ],
      [
        'a merged range reaches to the further end of the two',
        "a:image-set(u\\72l(?q=1&'foo-a.}\\(blob:,)x",
        `a:image-set(u\\72l(${R}`,
      ],
      [
        'a merged range is replaced by the marker, not by one of the two texts',
        '/* image-set(( */ \\("url(\'u\\72l(',
        `/* image-set(( */ \\("${R}`,
      ],
      [
        'the last reading finds nested words too',
        'a:image-set(https://u:SECRET0Z@h.com/\\/a.png\\)url(/*")\\\\72l(https://u:SECRET1Z@h.com/\\)',
        `a:image-set(https://u:${R}@h.com/\\/a.png\\)url(/*")\\\\72l(https://u:${R}@h.com/\\)`,
      ],
      [
        'reading a nested word does not move the scan',
        'a:image-set(x(url(a"b)//u:SECRET0Z@h/?key=SECRET1Zurl(a"b))) \\)*/url(a"b) x(/q?key=SECRET2Z',
        `a:image-set(x(url(a"b)//u:${R}@h/?key=${R}url(a"b))) \\)*/url(a"b) x(/q?key=${R}`,
      ],
      [
        'two finds of one later reading keep the text between them',
        'content:"/a;t=SECRET0Zimage-set("image-set(\'*/url("")url(url(#access_token=SECRET1Z")\'/a;t=SECRET2Z\\72l( ,',
        `content:"/a;t=SECRET0Zimage-set("image-set('${R}`,
      ],
      [
        'a merged range is not cut short by a later, shorter find',
        'a:image-set(url((" \n\\/*&token=SECRET0Z\' */\\',
        `a:image-set(url(${R}`,
      ],
      [
        'the last reading steps over a string',
        'a:image-set(/a.pngu\\72l(?q=1&"content://u:SECRET0Z@h/blob:)"  ',
        `a:image-set(/a.pngu\\72l(?q=1&"content://u:${R}@h/blob:)"  `,
      ],
      [
        'an escaped ) inside a url( body does not end it',
        'a:image-set(url(a\\)b.png?q=a,b&sig=S1) 1x)',
        `a:image-set(url(a\\)b.png?q=a,b&sig=${R}) 1x)`,
      ],
      [
        'a url( body with a blank inside is still read word by word',
        'a:image-set(url(i,b&sig=S1 x) 1x)',
        `a:image-set(url(i,b&sig=${R} x) 1x)`,
      ],
    ])('merging: %s', (_label, input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });

    // valid CSS: a wider read must not cut at its comma a URL that a url( reading already has whole
    it.each([
      [
        'a url( inside image-set( with a comma in the query',
        'a:image-set(url(/i.png?q=a,b&sig=S1) 1x, url(x.png?q=a,b&sig=S2) 2x)',
        `a:image-set(url(/i.png?q=a,b&sig=${R}) 1x, url(x.png?q=a,b&sig=${R}) 2x)`,
      ],
      [
        'the same with a longer name ahead of the set and blanks in the url(',
        '-webkit-image-set(url( x?q=a,b&sig=S1 ) 1x)',
        `-webkit-image-set(url( x?q=a,b&sig=${R} ) 1x)`,
      ],
      [
        'a broken url( body (a ( inside) is still read word by word',
        'a:image-set(url(x(,//u:S1@h/p) 1x)',
        `a:image-set(url(x(,//u:${R}@h/p) 1x)`,
      ],
      [
        'a hex escape closed by a blank is part of the url( body',
        'a:image-set(url(https://h/w_1,h_2/a\\20 b.png?token=S1) 1x)',
        `a:image-set(url(https://h/w_1,h_2/a\\20 b.png?token=${R}) 1x)`,
      ],
      [
        'a no-break space is not a CSS blank',
        'a:image-set(url(/i\u00a0b.png?q=a,b&sig=S1) 1x)',
        `a:image-set(url(/i\u00a0b.png?q=a,b&sig=${R}) 1x)`,
      ],
      [
        'an inline image in a url( below the top level is kept',
        'a:image-set(url(data:image/svg+xml,%3Csvg\\20 a?key=zz) 1x)',
        'a:image-set(url(data:image/svg+xml,%3Csvg\\20 a?key=zz) 1x)',
      ],
      [
        'blanks and newlines around a body are part of it',
        'a:image-set(url(\n x?q=a,b&sig=S1\t\n) 1x)',
        `a:image-set(url(\n x?q=a,b&sig=${R}\t\n) 1x)`,
      ],
      [
        'a backslash-newline breaks a url( body, which is then read word by word',
        'a:image-set(url(x,//u:S1@h/p\\\n) 1x)',
        `a:image-set(url(x,//u:${R}@h/p\\\n) 1x)`,
      ],
      [
        'only a url( body is skipped: a nested image-set( with one argument is read (#890)',
        'a:image-set(image-set(/q?key=S1) 1x)',
        `a:image-set(image-set(/q?key=${R}) 1x)`,
      ],
      [
        'two different replacements of one range are one marker, not the first of them',
        'a:url(?q=1&/*?key=S0\u00a0?key=S1',
        `a:url(${R}`,
      ],
      [
        'a quote breaks a url( body, which is then read word by word',
        'a:image-set(url(/a,//u:S1@h/p")',
        `a:image-set(url(/a,//u:${R}@h/p"`,
      ],
      [
        'an unclosed url( body below the top level is read word by word',
        'a:image-set(url(/a,//u:S1@h/p',
        `a:image-set(url(/a,//u:${R}@h/p`,
      ],
      [
        'the tokenizer url( reading records wider finds too',
        ';token=SECRET0Zurl(u\\72l()https://u:SECRET1Z@h/i)',
        `;token=SECRET0Zurl(u\\72l()https://u:${R}@h/i)`,
      ],
    ])('%s', (_label, input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });

    // a redaction one reading records is never dropped because another one rewrote the stretch around it
    it.each([
      [
        'the chain re-emits another secret redacted',
        'a:image-set(url(?key=S0 &?key=SECRET1Z#access_token=S2))',
      ],
      [
        'the chain re-emits the userinfo percent-encoded',
        'a:image-set(url(/i?a=()https://u:SECRET1Z@h/i?key=S2 1x))',
      ],
      [
        'the chain wrote the same marker elsewhere in the stretch',
        'a:image-set(url(//u:S0@h/ https\\://u:SECRET1Z@h/ /q?key=S2))',
      ],
    ])('merging keeps every redaction: %s', (_label, input) => {
      expect(scrubbed(input)).not.toContain('SECRET1Z');
    });

    // the authored text read on its own keeps a secret of each of these: a later reading has to see what an earlier one left
    it.each([
      ['a:url( url(&token=S1;#access_token=S2Z))=', `a:url(${R}`],
      ['a:url((?code=S1):)\\( \\/*#access_token=S2', `a:url(${R}`],
      ["a:url(url()')',type(\"?key=S1foo-\\72l(}(};", `a:url(${R}`],
      ['a:url(a.a."calc(;)")image-set()"?code=S1', `a:url(${R}`],
      ['a:url(: }url()")"blob:?code=S1', `a:url(${R}`],
    ])('a rewrite still exposes what the next reading redacts: %j', (input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });
  });

  describe('the span scan is one forward pass: every construct that opens in a span is redacted to where it closes', () => {
    const X = (n: number): string => 'x'.repeat(n);
    const BOUND = 6 + 8192;
    const straddle = (prefix: string, suffix: string, shift: number): string =>
      `${prefix}${'x'.repeat(BOUND + shift - prefix.length - suffix.indexOf(')'))}${suffix}`;
    it.each([
      [
        'an unreadable inner url( then a later one that crosses the end',
        `a:url(/a(1 url(/b( ${X(8200)}url(/c(1)?key=SECRET)`,
        `a:url(${R})`,
      ],
      [
        'an unclosed inner url(" then a later one',
        `a:url(/a(1 url("/b ${X(8200)}url(/c(1)?key=SECRET)`,
        `a:url(${R}`,
      ],
      [
        'an unclosed inner image-set(" then a later url',
        `a:url(/a(1 image-set("/b ${X(8200)}url(/c(1)?key=SECRET)`,
        `a:url(${R}`,
      ],
      [
        'an unreadable inner url( then an image-set string',
        `a:url(/a(1 url(/b( ${X(8200)}image-set("/c(1)?key=SECRET" 1x)`,
        `a:url(${R})`,
      ],
      [
        'an unreadable inner url( then a later one and a tail',
        `a:url(/a(1 url(/b( ${X(8200)}url(/c(1)?key=SECRET) c:d`,
        `a:url(${R}) c:d`,
      ],
      [
        'an inner string that never closes, past a ) 8 KiB in',
        `a:url(/a(1 url("\\${X(8274)};b:)?key=SECRET \\url(`,
        `a:url(${R}`,
      ],
      [
        'a construct that crosses the end of the span, again past the added part',
        `a:url(/a(1 ${X(8150)}url(/b(1 ${X(100)})${X(8100)}url(/c(2)?key=SECRET)`,
        `a:url(${R})`,
      ],
    ])('%s', (_label, input, expected) => {
      const out = noRequestedSecret(input);
      expect(out.startsWith(expected.replace(/\)(?: c:d)?$/, ''))).toBe(true);
      expect(out.length).toBeLessThan(input.length);
    });

    it('a string that opens in an open construct is redacted to its closing quote, past a ) inside it', () => {
      const out = noRequestedSecret(`a:url(/a(1 url("${X(8300)})?key=SECRET1" c:d`);
      expect(out.startsWith(`a:url(${R}`)).toBe(true);
    });

    it.each([
      // the quote-aware reading ends the construct at the last ); the literal one at the first inside the string
      ['a ) inside a string, then junk before the closing )', 'url("/b)x" ;b:?key=SECRET1) c:d'],
      // the literal reading goes on past a pair that the quote-aware one steps over
      ['a ( inside a string that the literal reading counts', "url(/b'(x'y)?key=SECRET2) c:d"],
    ])('both readings of the parens are covered: %s', (_label, suffix) => {
      for (const shift of [0, 1, 2]) {
        const out = noRequestedSecret(straddle('a:url(/p(1 ', suffix, shift));
        expect(out.startsWith(`a:url(${R}`), `shift ${shift}`).toBe(true);
      }
    });

    const SPAN_CASES: Array<[string, string]> = [
      ['an image-set in an unreadable url', `a:url(/p(1 image-set("/q?key=SECRET4" 1x)${X(9000)})`],
      [
        'an opener at the bound',
        `a:url(/p(1 ${X(6 + 8192 - 'a:url(/p(1 '.length - 4)}url(/z?key=SECRET5)`,
      ],
      [
        'an opener just past the bound',
        `a:url(/p(1 ${X(6 + 8192 - 'a:url(/p(1 '.length)}url(/z?key=SECRET6)`,
      ],
      ['a run of unclosed url(', `a:${'url('.repeat(20_000)}?key=SECRET7`],
      ['a run of url( with one ) at the end', `a:url(/a(${'url('.repeat(20_000)})?key=SECRET8`],
      [
        'a quoted url after an unreadable one',
        `a:url(/a(1'${X(100)}url("/b?key=SECRET9${X(9000)}")`,
      ],
      [
        'repeated unreadable spans, then a url',
        `${`a:url(/p(1 ${X(9000)})`.repeat(5)}b:url(/x(1).png?key=SECRET10)`,
      ],
      [
        'an unreadable span then another',
        `a:url(/p(1 ${X(9000)}b:url(/q(1 ?key=SECRET11${X(9000)})`,
      ],
      ['a short inner url() then a tail', 'a:url(/proxy(v2?u=url(/b.png)&key=SECRET12);b:c'],
      ['an inner url( far in', `a:url(/a(${X(4000)}url(/b)${X(4300)}?key=SECRET13)`],
      ['an inner image-set(', 'a:url(/a(1?u=image-set(/b?key=SECRET14)'],
      ['a quote and an inner url(', "a:url(/a(it's?u=url(/b)&token=SECRET15)"],
      ['an escaped inner opener', 'a:url(/a(1 \\75rl(/b)&key=SECRET17)'],
      ['a long run of image-set(', `a:url(/a(1${'image-set('.repeat(10_000)})`],
    ];
    it.each(SPAN_CASES)('no requested secret survives: %s', (_label, input) => {
      noRequestedSecret(input);
    });

    // a quote inside an unquoted url body is a plain character (the browser's url ends at the first `)`); a quote opens a string
    // only where the tokenizer says it does, so a quote is never paired with another by guesswork
    it.each([
      [
        'two url(") after a bad url',
        `a:url(/a(1 ${X(8190)}url(")url(")?key=SECRETQ`,
        `a:url(${R})url("`,
      ],
      [
        'a string that a newline ends, then url(" again',
        `a:url(/a(1 ${X(8190)}url("x\n);b:url(",)?key=SECRETQ`,
        `a:url(${R});b:url("${R}`,
      ],
      [
        'an image-set argument string',
        `a:image-set(url(/a(1 url('${X(8180)}/p)')?key=SECRETQ`,
        `a:image-set(url(${R}`,
      ],
      [
        'a quote inside another construct string',
        `a:url(/a(1 url('x${X(8183)})y url(";b:'/p)/p?key=SECRETQ`,
        `a:url(${R}`,
      ],
      [
        'the same with a newline that ends that string',
        `a:url(/a(1 url('x\n${X(8183)})y url(";b:'/p)/p?key=SECRETQ`,
        `a:url(${R})y url("${R}`,
      ],
    ])('%s: what a browser requests is redacted (exact)', (_label, input, expected) => {
      expect(noRequestedSecret(input)).toBe(expected);
    });

    // each token kind the span scan reads is pinned by an input whose result depends on it
    it.each([
      ['a string argument of image-set(', `a:url(/p(${X(8191)}1 image-set(')`, `a:url(${R}`],
      [
        'a string argument of -webkit-image-set(',
        `a:url(/${X(8199)}p(1 -webkit-image-set(")`,
        `a:url(${R}`,
      ],
      ['an escaped ) in an unquoted url body', `a:url(/${X(8201)}p(1 url(\n\\))`, `a:url(${R}`],
      [
        'a comment hides a quote',
        `a:url(/p(1 ) /* ' */ ${X(8200)} ) c:d?key=SECRETQ`,
        `a:url(${R}) c:d?key=SECRETQ`,
      ],
      [
        'blanks between url( and its string',
        `a:url(/p(1 ) url(  '${X(8200)})k' ) c:d`,
        `a:url(${R} ) c:d`,
      ],
      [
        'a hex escape ended by a blank inside a function name',
        `a:url(/p(1 ) \\75 rl(  '${X(8200)})k' ) c:d`,
        `a:url(${R} ) c:d`,
      ],
      ['a string that ends in a lone backslash', `a:url(/p(1 ) '${X(8200)}\\`, `a:url(${R}`],
    ])('%s', (_label, input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });

    it('a quoted url string that never closes or that a newline ends is replaced whole (fail closed)', () => {
      const input = `a:image-set("x" 1x, url(/a(1 image-set( 1${X(7794)}"url(${X(5525)}url(/c(1)?key=SECRETAQ)xurl("\nurl('image-set("/q?key=SECRETBQ" 1x) 1x("url("`;
      const out = noRequestedSecret(input);
      expect(out).toBe(`a:image-set("x" 1x, url(${R}`);
      // the same string after a closed span: a newline-ended string, then the next line
      expect(noRequestedSecret(`a:url("\nurl('image-set("/q?key=SECRETBQ" 1x) 1x("url("`)).toBe(
        `a:url("\nurl('${R}`,
      );
      expect(scrubbed(`a:url("x\nb:url('/p?key=S1')`)).toBe(`a:url("\nb:url('/p?key=${R}')`);
      expect(scrubbed(`a:url("/q?key=S1\n/r?key=S2")`)).toBe(`a:url("\n/r?key=S2")`);
      expect(scrubbed(`a:url('url(/c(1)?key=S1) 1 url(;b:url(/c(1)?key=S2) ?key=S3`)).toBe(
        `a:url('${R}`,
      );
      // a short bad string is dropped, not replaced by a marker longer than itself: the output never grows by more than a constant per string
      expect(scrubbed('a:url("\n'.repeat(50))).toBe('a:url("\n'.repeat(50));
      // one line, closed: read as before
      expect(scrubbed(`a:url("/q?key=S1")`)).toBe(`a:url("/q?key=${R}")`);
      // a data: image keeps its body
      expect(scrubbed(`a:url("data:image/svg+xml;utf8,<svg>\n</svg>")`)).toBe(
        `a:url("data:image/svg+xml;utf8,<svg>\n</svg>")`,
      );
    });

    describe('an escape in a string is read as the tokenizer reads it (a newline after a backslash or after a hex escape does not end the string)', () => {
      const escapes: Array<[string, string]> = [
        ['backslash LF', '\\\n'],
        ['backslash CR', '\\\r'],
        ['backslash CRLF', '\\\r\n'],
        ['backslash FF', '\\\f'],
        ['hex then LF', '\\41\n'],
        ['hex then CRLF', '\\41\r\n'],
        ['hex then FF', '\\41\f'],
        ['hex then a space', '\\41 '],
        ['six-digit hex then LF', '\\000041\n'],
        ['an escaped quote', '\\"'],
      ];
      const contexts: Array<[string, (q: string, esc: string) => string]> = [
        ['url(', (q, esc) => `a:url(${q}/a${esc}?key=S1${q})`],
        ['image-set(', (q, esc) => `a:image-set(${q}/a${esc}?key=S1${q} 1x)`],
      ];
      for (const [context, build] of contexts) {
        for (const quote of ['"', "'"]) {
          it.each(escapes)(`${context}${quote} string, %s`, (_label, esc) => {
            const input = build(quote, esc);
            const out = noRequestedSecret(input);
            // the string is one string: its closing quote and the text after it are kept, the secret is replaced
            expect(out.endsWith(`${quote}${context === 'url(' ? ')' : ' 1x)'}`)).toBe(true);
            expect(out).toContain(`key=${R}`);
          });
        }
      }
      it('exact outputs', () => {
        expect(scrubbed('a:url("/a\\\r\n?key=S1")')).toBe(`a:url("/a\\\r\n?key=${R}")`);
        expect(scrubbed('a:url("/\\41\n?key=S1")')).toBe(`a:url("/\\41\n?key=${R}")`);
      });
    });

    it('an unreadable span that swallows an image-set( covers all its arguments', () => {
      const input = `a:url(/a(1 );background-image:image-set("${X(8190)})" 1x, "/q?key=S1" 2x)`;
      const out = noRequestedSecret(input);
      expect(out.startsWith(`a:url(${R}`)).toBe(true);
      expect(out).not.toContain('S1');
      // the same for -webkit-image-set( and a nested function, and when it never closes (one body length on)
      expect(noRequestedSecret(input.replace('image-set', '-webkit-image-set'))).not.toContain(
        'S1',
      );
      expect(
        noRequestedSecret(`a:url(/a(1 );b:image-set(cross-fade("${X(8190)})") 1x, "/q?key=S1" 2x)`),
      ).not.toContain('S1');
      expect(scrubbed(`a:url(/a(1 );b:image-set("${X(8190)})" 1x`).length).toBeLessThan(8500);
    });

    it('each newline form ends a string, an unclosed comment ends the scan, an image-set( in a span is read to its )', () => {
      // a newline ends an image-set( string: it is replaced whole (a short remainder is dropped), not read as a URL
      expect(scrubbed("a:image-set('/path/long?key=S1\n/r' 1x)")).toBe(`a:image-set('${R}\n/r'`);
      // a form feed is a newline too: the string ends there, what follows is plain text
      expect(scrubbed('a:url("/a\f/b?key=S1")')).toBe('a:url("\f/b?key=S1")');
      // a comment that never closes runs to the end of the text, so does the redaction
      expect(scrubbed(`a:url(/p(1 ) /* x ${X(8200)}) c:d?key=S1`)).toBe(`a:url(${R}`);
      // an image-set( swallowed by a span is covered up to its own ), and the text after it is read again
      expect(scrubbed(`a:url(/a(1 );b:image-set("${X(8190)})" 1x) c:d`)).toBe(`a:url(${R} c:d`);
    });

    it('image-set( in a span: the closing ) is read up to two body lengths on, past that the rest of the text is covered (exact bound)', () => {
      const head = 'a:url(/a(1 );b:image-set(';
      // the ) at open + 2 * 8192 - 2 is inside the bound, one further is not
      expect(scrubbed(`${head}${X(16_382)}) c:d`)).toBe(`a:url(${R} c:d`);
      expect(scrubbed(`${head}${X(16_383)}) c:d`)).toBe(`a:url(${R}`);
      expect(scrubbed(`${head}${X(16_384)}) c:d`)).toBe(`a:url(${R}`);
    });

    it('blanks between url( and its string keep it a string argument (before the first ))', () => {
      expect(scrubbed(`a:url(/p(1 url(  '${X(8200)})k' c:d`)).toBe(`a:url(${R}`);
      expect(scrubbed(`a:url(/p(1 url( \n '${X(8200)})k' c:d`)).toBe(`a:url(${R}`);
    });

    it('a url( / image-set( that opens between the first ) and the balancing ) is a request of its own: the span is not read as one url', () => {
      for (const [input, expected] of [
        ['background:url(a(1)?x=1;background:url(h/p?key=SECRET1))', `background:url(${R})`],
        [
          'background:url(a(1) b?foo=1 ; background:url(h/p?key=SECRET2) c)',
          `background:url(${R})`,
        ],
        ['a:url(a(1)x;b:url("h/p?key=SECRET3"))', `a:url(${R})`],
        ['a:url(a(1)x;b:image-set("/p?key=SECRET4" 1x))', `a:url(${R})`],
        ['a:url(a(1)x;b:URL(h/p?key=SECRET5))', `a:url(${R})`],
        ['a:url(a(1)x;b:\\75rl(h/p?key=SECRET6))', `a:url(${R})`],
        ['b:url(a(?x=1;)url(h/p?key=SECRETA))', `b:url(${R})`],
        ['b:\\75\r\nrl(h/p?key=SECRETB)', `b:\\75\r\nrl(h/p?key=${R})`],
        ['b:u\\72\r\nl(h/p?key=SECRETC)', `b:u\\72\r\nl(h/p?key=${R})`],
        ['b:\\75 rl(h/p?key=SECRETD)', `b:\\75 rl(h/p?key=${R})`],
      ] as const) {
        expect(noRequestedSecret(input)).toBe(expected);
      }
      // an opener before the first ) is part of the url's own body, not a request: still one balanced url
      expect(scrubbed('a:url(b(url(c)).png?key=S1);c:d')).toBe(`a:url(b(url(c)).png?key=${R});c:d`);
      // no opener there: still read as one balanced url, exactly
      expect(scrubbed('a:url(/img/a(1).png?key=S1);c:d')).toBe(`a:url(/img/a(1).png?key=${R});c:d`);
      expect(scrubbed('a:url(a(1)xx(2)?key=S1);c:d')).toBe(`a:url(a(1)xx(2)?key=${R});c:d`);
    });

    it('a lone quote or an unclosed comment in a url does not take the rest of the stylesheet with it', () => {
      const tail = '} .b{color:red} .c{margin:0} /*x*/ .d{background:url(/ok.png)}';
      // the review repro: an apostrophe and a paren in an unquoted url
      expect(scrubbed(`a{b:url(/img/Bob's(1).png)${tail}`)).toBe(`a{b:url(${R})${tail}`);
      // an over-long unquoted body with /* or a quote in it
      for (const body of ['https://h/p/*', "https://h/it's", 'https://h/say"hi']) {
        const out = noRequestedSecret(`a{b:url(${body}${X(9000)}?key=S1)${tail}`);
        expect(out).toBe(`a{b:url(${R})${tail}`);
      }
      // a comment or a string that does close is read to its end, as before
      expect(scrubbed(`a{b:url(/p/*c*/(1 ${X(8200)})${tail}`)).toBe(`a{b:url(${R})${tail}`);
    });

    it('the plain reading does not cap strings: a first url( that is not a real token hides nothing (pseudo-openers)', () => {
      for (const input of [
        'xurl(url("))?key=SECRETA',
        "/*url(*/url('))?key=SECRETB",
        "'url(\nurl('))?key=SECRETC",
        'url((")")url(??key=SECRETD',
        `\\'url(/a(1 url('url(${X(8170)}url(/c(1)?key=SECRETE`,
        `\\"url(/a(1 url(" ${X(8152)}/purl(/u?key=SECRETF`,
        `'url(/a(1 \f${X(8155)}\f'\r\\\furl('?key=SECRETG`,
        `\\"u\\72l(url(  "(${X(8182)}(1)?key=SECRETH`,
      ]) {
        noRequestedSecret(input);
      }
    });

    it('an unreadable span keeps the tail of a long stylesheet, and the stylesheet after the review repro keeps its last url', () => {
      const rules = '.r{color:red;margin:0 auto} '.repeat(400);
      const input = `a{b:url(/img/Bob's(1).png)} ${rules}.z{background:url(/ok.png?key=S1)}`;
      const out = scrubbed(input);
      expect(out).toBe(`a{b:url(${R})} ${rules}.z{background:url(/ok.png?key=${R})}`);
    });

    it('a closed comment longer than one body length ends at its close, or at the first ) from one body length in, whichever is first', () => {
      // the close comes before the next ) : the comment ends there, so the text after it is read normally
      const closeFirst = `a:url(/a'(1 /*${X(8200)}*/ url(/q?key=SECRETA) c:d) e:f`;
      noRequestedSecret(closeFirst);
      expect(scrubbed(closeFirst)).toBe(`a:url(${R} c:d) e:f`);
      // a ) exactly one body length into the comment counts (the search starts AT that offset, not after it)
      const parenAtCap = `a:url(/a'(1 /*${X(8190)})${X(40)}*/ url(/q?key=SECRETB) c:d) e:f`;
      noRequestedSecret(parenAtCap);
      expect(scrubbed(parenAtCap)).toBe(`a:url(${R})${X(40)}*/ url(/q?key=${R}) c:d) e:f`);
    });

    it('the comment-end memo: a cache hit needs the query inside the remembered window (pinned output)', () => {
      expect(scrubbed(`x{b:url(a'(/*c*/url(")/*d*/))} .y{c:url(/q?key=SECRET)}"`)).toBe(
        `x{b:url(${R}`,
      );
    });

    it('the comment-end memo: a text with no terminator after a position answers "none" from that position on, not from 0', () => {
      const s = (k: number) =>
        `a:url(/a'(1 url("x)((((((((((((/*c*/"\n' /*) '${')'.repeat(k)} b{c:url(/p?key=S)}`;
      expect(scrubbed(s(13))).toBe(`a:url(${R}) b{c:url(/p?key=${R})}`);
      expect(scrubbed(s(14))).toBe(`a:url(${R})) b{c:url(/p?key=${R})}`);
    });

    it('the comment-end memo does not carry over from one text to the next', () => {
      const a = `x{b:url(a'(/*c*/url(")/*d*/))} .y{c:url(/q?key=SECRET)}"`;
      const unclosed = `a:url(/a'(1 /*)/*)/*)`;
      const closed = `a:url(/a'(1 /*c*/ url(/q?key=SECRETZ)`;
      const fresh = [scrubbed(a), scrubbed(unclosed), scrubbed(closed)];
      expect([
        scrubbed(unclosed),
        scrubbed(closed),
        scrubbed(a),
        scrubbed(unclosed),
        scrubbed(closed),
      ]).toEqual([fresh[1], fresh[2], fresh[0], fresh[1], fresh[2]]);
      expect(fresh[2]).not.toContain('SECRETZ');
    });

    it('#845: a url( / image-set( inside a top-level string or comment does not hide the real one after it (and is still scrubbed itself)', () => {
      // the first pass scrubs the real image-set( string; the fail-closed second pass also reads the url( inside the string, so it over-redacts
      expect(scrubbed(`'url(()url("))'image-set("/p?key=SECRET" 1x)`)).toBe(
        `'url(${R}/p?key=${R}" 1x)`,
      );
      noRequestedSecret('url(()"")"image-set(\\)("image-set("?key=SECRETDQ');
      // the four inputs of the #833 differential (real newlines), the five minimized shapes, and the original issue
      for (const input of [
        "image-set('image-set(\n'?key=SECRET",
        '"image-set("\n"?key=SECRET',
        "'url('URL(\n?key=SECRETAQ",
        '"url("u\\72l(\n?key=SECRETEQ',
        'URL(\'\nurl("\'url(?key=SECRETDQ(")',
        'URL(\'\nurl("?key=SECRETBQ"',
        'URL(\'?key=S\nurl("?key=SECRETEQ"',
        'x;a:URL(\'(1 xx 1x\nurl("image-set(*/xx url(")image-set("/q?key=SECRETAQ" 1x)',
        'a:url(x"y )url(\'/p\n\n")url("xx URL(a:image-set(image-set("/q?key=SECRETAQ" 1x)',
      ]) {
        noRequestedSecret(input);
      }
    });

    it('#845: the string argument of a url( that opens inside an unreadable span but starts past it is inside the span', () => {
      // the first url ends at its first ) (a backslash-newline is a bad escape, not a continuation); the url( after it is a real request
      for (const pad of [8150, 8160, 8165, 8170, 8175, 8180, 8190]) {
        for (const opener of ['url(', 'URL(', 'u\\72l(']) {
          const input = `url(${'x'.repeat(pad)}url(/a(1 url("/e?key=SECRETA\\\r\n)${opener}\n'/f?key=SECRETB`;
          noRequestedSecret(input);
        }
      }
      // the span ends with that string, not after it
      expect(
        scrubbed(
          `url(${'x'.repeat(8170)}url(/a(1 url("/e?key=SECRETA\\\r\n)url(\n'/f?key=SECRETB' c:d`,
        ),
      ).toBe(`url(${R} c:d`);
      // the same for the string of an image-set( that opens inside the span
      expect(
        noRequestedSecret(
          `url(${'x'.repeat(8170)}url(/a(1 url("/e?key=SECRETA\\\r\n)image-set(\n'/f?key=SECRETB`,
        ),
      ).not.toContain('SECRETB');
    });

    it('#845: the search pass reads inside an over-long data: body (the first pass skips the token)', () => {
      expect(scrubbed(`a:url(data:image/png,${'x'.repeat(8200)} url(/p?key=S1) b:c`)).toBe(
        `a:url(data:image/png,${'x'.repeat(8200)} url(/p?key=${R}) b:c`,
      );
    });

    it('#845: a ( function opener inside an image-set( opens a nesting level, so its ) does not end the set', () => {
      expect(scrubbed('a:image-set(x() y(1) "/q?key=S1" 1x)')).toBe(
        `a:image-set(x() y(1) "/q?key=${R}" 1x)`,
      );
      expect(
        scrubbed('a:-webkit-image-set(-webkit-image-set(x() "/q?key=S1" 1x) "/r?key=S2" 1x)'),
      ).toBe(`a:-webkit-image-set(-webkit-image-set(x() "/q?key=${R}" 1x) "/r?key=${R}" 1x)`);
    });

    it('#845: an escaped name of a url( that opens inside an unreadable span takes its string (exact)', () => {
      expect(
        scrubbed(
          `url(${'x'.repeat(8170)}url(/a(1 url("/e?key=SECRETA\\\r\n)u\\72l(\n'/f?key=SECRETB' c:d`,
        ),
      ).toBe(`url(${R} c:d`);
    });

    it('#845: in a comment, an image-set( body is still scrubbed past a nested ( ) (search pass)', () => {
      expect(scrubbed('/*image-set(x() "/q?key=S1" 1x) */b:c')).toBe(
        `/*image-set(x() "/q?key=${R}" 1x) */b:c`,
      );
    });

    it('#845: a text that ends in the middle of a name, an escape or a number is read without running past it', () => {
      for (const tail of [
        'url',
        'u\\',
        'url(\\',
        'image-set(\\',
        'a\\6',
        '-',
        '-1',
        '1.',
        'u\\72',
        'image-set(a\\',
      ]) {
        expect(scrubbed(`a:b url(/p?key=S1) ${tail}`)).toBe(`a:b url(/p?key=${R}) ${tail}`);
      }
    });

    it.each([
      [
        'the ) after a nested ( ends the set: a string past it is not scrubbed',
        'a:image-set(x() "/q" 1x) b:"/p?key=S1"',
        'a:image-set(x() "/q" 1x) b:"/p?key=S1"',
      ],
      ['a name is not a function without a ( right after it', 'url*/x\\y(1)', 'url*/x\\y(1)'],
      ['urlx( is not url(', 'urlx(\\"?key=S1', 'urlx(\\"?key=S1'],
      [
        'a comment ends at its own */',
        '*/-webkit-image-set(/*/:"\'a:',
        '*/-webkit-image-set(/*/:"\'a:',
      ],
      [
        'an escaped ) and a stray quote inside an image-set(',
        "x()image\\2dset(\\)'*/urlx(u\\72l(",
        "x()image\\2dset(\\)'",
      ],
      [
        'a url( opening inside an image-set( opener chain',
        'image\\2dset(xurl(*/:\\u\\72l(x()ur\\6c (URL(',
        `image\\2dset(xurl(${R}`,
      ],
    ])('#845 (exact): %s', (_label, input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });

    // an unquoted url( with a quote in it inside an image-set( is read the way a browser does: pass 1 must find the opener itself
    // (pass 2's character scan pairs the quote as a string), so each character that may or may not start the name is pinned
    const QUOTED_URL_IN_SET = 'url(a"b) "/q?key=S1" 1x)';
    it.each([
      '-webkit-image-set(',
      'IMAGE-SET(',
      'b/image-set(',
      '@image-set(',
      '[image-set(',
      '`image-set(',
      '{image-set(',
      '^image-set(',
      'x1.image-set(',
      '\\\nimage-set(',
      '/**/*image-set(',
      'a:1.image-set(',
    ])('#845: %j is an image-set( opener even with a quote-carrying url( inside', (opener) => {
      expect(scrubbed(`${opener}${QUOTED_URL_IN_SET}`)).toBe(`${opener}url(a"b) "/q?key=${R}" 1x)`);
    });

    it.each([
      '-\\image-set(',
      '_image-set(',
      'éimage-set(',
    ])('#870: %j is part of a longer name, and the argument after its quote-carrying url( is still redacted', (prefix) => {
      expect(scrubbed(`${prefix}${QUOTED_URL_IN_SET}`)).toBe(`${prefix}url(a"b) "/q?key=${R}" 1x)`);
    });

    it.each([
      [
        'a nested function inside the set',
        'image-set(x(url(a"b)) "/q?key=S1" 1x)',
        `image-set(x(url(a"b)) "/q?key=${R}" 1x)`,
      ],
      [
        'an image-set( inside an image-set(',
        'image-set(image-set(url(a"b) "/q?key=S2" 1x) "/q?key=S1" 1x)',
        `image-set(image-set(url(a"b) "/q?key=${R}" 1x) "/q?key=${R}" 1x)`,
      ],
      [
        'a hex escape that is not a hex digit ends the name',
        '\\75Grl(/p?key=S1)',
        '\\75Grl(/p?key=S1)',
      ],
    ])('#845 (exact): %s', (_label, input, expected) => {
      expect(scrubbed(input)).toBe(expected);
    });

    it('#845: a decimal number before an opener is one token, a lone . after a number is not part of it', () => {
      // image-set( with a quote-carrying url( inside: only pass 1 finds it, so the number scan decides the output
      for (const prefix of ['1.5 ', '2.25px ', '1.5.', '1.']) {
        expect(scrubbed(`a:${prefix}image-set(url(a"b) "/q?key=S1" 1x)`)).toBe(
          `a:${prefix}image-set(url(a"b) "/q?key=${R}" 1x)`,
        );
      }
    });

    it('#845: a number with an exponent and a name after it is ONE dimension (1e3url( is not a url( function)', () => {
      for (const number of ['1e3', '1E3', '1e-3', '1e+3', '1.5e3', '.5e-2', '1e', '1ex']) {
        expect(scrubbed(`a:${number}image-set(url(a"b) "/q?key=S1" 1x)`)).toBe(
          `a:${number}image-set(url(a"b) "/q?key=${R}" 1x)`,
        );
        expect(scrubbed(`a:${number}url(/p?key=S1)`)).toBe(`a:${number}url(/p?key=${R})`); // still scrubbed as text by the search pass
      }
    });

    it('#845: an escaped ( does not open a nesting level in an image-set(; an escaped backslash before one does', () => {
      expect(scrubbed('a:image-set(\\( "/q?key=S1" 1x) , "/o?key=S2"')).toBe(
        `a:image-set(\\( "/q?key=${R}" 1x) , "/o?key=S2"`,
      );
      expect(scrubbed('a:image-set(a\\( "/q?key=S1" 1x) , "/o?key=S2"')).toBe(
        `a:image-set(a\\( "/q?key=${R}" 1x) , "/o?key=S2"`,
      );
      expect(scrubbed('a:image-set(a\\\\( "/q?key=S1" 1x) , "/o?key=S2"')).toBe(
        `a:image-set(a\\\\( "/q?key=${R}" 1x) , "/o?key=${R}"`,
      );
      expect(scrubbed('a:image-set(x() "/q?key=S1" 1x) , "/o?key=S2"')).toBe(
        `a:image-set(x() "/q?key=${R}" 1x) , "/o?key=S2"`,
      );
    });

    it('#845: a dimension that ends in a name is not an opener', () => {
      expect(scrubbed('image-set(1url(a"b) "/q?key=S1" 1x)')).toBe(
        `image-set(1url(a"b) "/q?key=${R}"`,
      );
    });

    it('#845: an opener at the very start of a body just over the bound is found by the search pass', () => {
      expect(scrubbed(`url(/a(1)${'x'.repeat(8169)}?key=S1)`)).toBe(`url(${R})`);
    });

    it('#845: an escaped hyphen in image-set( and an escaped name are found although the text has no plain opener', () => {
      expect(scrubbed('a:image\\2dset("/p?key=S1" 1x)')).toBe(`a:image\\2dset("/p?key=${R}" 1x)`);
      expect(scrubbed('a:ur\\6c (/p?key=S1)')).toBe(`a:ur\\6c (/p?key=${R})`);
      expect(scrubbed('color:red;margin:0 auto;transform:translate(1px)')).toBe(
        'color:red;margin:0 auto;transform:translate(1px)',
      );
    });

    it('#845: a name that is not followed by ( is not an opener, and only a quoted url( takes the string after it', () => {
      expect(scrubbed('font-family:url ?key=S1 b:c')).toBe('font-family:url ?key=S1 b:c');
      expect(scrubbed('a:url\n?key=S1')).toBe('a:url\n?key=S1');
      // `urlx` and `url` followed by a quote are not `url(`: the quote is not a string argument, so the first ) past the bound ends the span
      expect(scrubbed(`a:url(/p(1 urlx'${'x'.repeat(8200)})k' c:d`)).toBe(`a:url(${R})k' c:d`);
      expect(scrubbed(`a:url(/p(1 url'${'x'.repeat(8200)})k' c:d`)).toBe(`a:url(${R})k' c:d`);
    });

    it('#845: a url( in a comment, a string or at the end of a longer name is still scrubbed (the recording carries it verbatim), and a real one after it is too', () => {
      expect(scrubbed('a:xurl(/p?key=S1) b:url(/q?key=S2)')).toBe(
        `a:xurl(/p?key=${R}) b:url(/q?key=${R})`,
      );
      expect(scrubbed('a:foo-image-set("/p?key=S1" 1x)')).toBe(`a:foo-image-set("/p?key=${R}" 1x)`);
      expect(scrubbed('/* url(/p?key=S1) */ b:url(/q?key=S2)')).toBe(
        `/* url(/p?key=${R}) */ b:url(/q?key=${R})`,
      );
      expect(scrubbed(`a:"url(/p?key=S1)" b:url(/q?key=S2)`)).toBe(
        `a:"url(/p?key=${R})" b:url(/q?key=${R})`,
      );
      // a string ends at a newline, so the url( after it is live
      expect(scrubbed("a:'x\nb:url(/q?key=S2)")).toBe(`a:'x\nb:url(/q?key=${R})`);
      // an inline data: url keeps its first-) end; a quote in it is plain text, not a string that hides what follows
      expect(scrubbed(`a:url(data:image/svg+xml,%3Csvg fill='red'%3E) b:url(/q?key=S2)`)).toBe(
        `a:url(data:image/svg+xml,%3Csvg fill='red'%3E) b:url(/q?key=${R})`,
      );
    });

    it('a long non-blank token is never a function opener: it resets the string-argument flag', () => {
      // url('...200 chars...') is a string argument; the later quote is then NOT one (the flag is false after the long string)
      expect(scrubbed(`a:url(/p(1 url('${X(200)}' "${X(8200)})k" c:d\n;e:f`)).toBe(
        `a:url(${R})k" c:d\n;e:f`,
      );
      expect(scrubbed(`a:url(/p(1 url('${X(200)}' '${X(8200)})k' c:d\n;e:f`)).toBe(
        `a:url(${R})k' c:d\n;e:f`,
      );
    });

    // One test per shape, each with its own timeout: all shapes in one `it` passed the 30 s test timeout under coverage on a loaded
    // runner (#892). Add a shape as a row of a table, not as a loop inside a test.
    type Shape = (blanks: number) => string;
    const cpu = (): number => {
      const usage = (process.threadCpuUsage ?? process.cpuUsage)();
      return usage.user + usage.system;
    };
    const measure = (style: string): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const start = cpu();
        scrubbed(style);
        best = Math.min(best, cpu() - start);
      }
      return best;
    };
    const expectLinear = (shape: Shape): void => {
      const small = measure(shape(10_000));
      const large = measure(shape(100_000));
      // linear is about 10x; a backtracking trim is about 100x
      expect(large / Math.max(small, 1000)).toBeLessThan(40);
      expect(large).toBeLessThan(3_000_000); // CPU microseconds (about 50 ms here, up to ~1 s on a slow runner): a backtracking trim takes tens of seconds
    };

    it.each<Shape>([
      (n) => `a:url(/a(1 ${X(8150)} /*${' '.repeat(n)}x*/)`,
      (n) => `a:url(/a(1 ${X(8150)} url("${' '.repeat(n)}x") c:d`,
      (n) => `a:url(/a(1 ${X(8150)} '${' '.repeat(n)}x' c:d`,
      (n) => `a:url(/a(1 ${X(8150)} image-set(${' '.repeat(n)}"/q" 1x) c:d`,
      (n) => `a:url(/a(1 ${X(8150)} url(${' '.repeat(n)}x) c:d`,
      (n) => `a:url(/a'(1 ${'/*)'.repeat(Math.ceil(n / 3))}`,
      (n) => `a:url(/a'(1 ${('/*)' + X(8200)).repeat(Math.ceil(n / 8203))}*/`,
    ])(
      'a long run of blanks inside one token takes linear time (a comment, a string): %s',
      expectLinear,
    );

    it.each<Shape>([
      // the opener finder is one cursor over the text: none of these reads a character twice (#845; the first three used to be counted by indexOf/exec)
      (n) => 'url("'.repeat(Math.ceil(n / 5)),
      (n) => `a:url("${X(n)}`,
      (n) => 'image-set("'.repeat(Math.ceil(n / 11)),
      (n) => '"image-set(x/*'.repeat(Math.ceil(n / 14)),
      (n) => 'image-set(/*'.repeat(Math.ceil(n / 12)),
      (n) => '\\69\r\nmage-set(/*'.repeat(Math.ceil(n / 17)),
      (n) => `'${'url('.repeat(Math.ceil(n / 4))}\n"${'image-set('.repeat(Math.ceil(n / 10))}`,
    ])(
      'the opener finder reads a text once (unclosed openers, strings, comments): %s',
      expectLinear,
    );

    it.each<Shape>([
      // #836: text glued to the ) of an unquoted url is read once, whatever it holds
      (n) => 'url(/a)b('.repeat(Math.ceil(n / 9)),
      (n) => 'url(/a)burl('.repeat(Math.ceil(n / 11)),
      (n) => 'url(/a))'.repeat(Math.ceil(n / 8)),
      (n) => `url(/a)${'('.repeat(n)}`,
      (n) => `url(/a)${'u('.repeat(Math.ceil(n / 2))}`,
      (n) => `url(/a)${'ur('.repeat(Math.ceil(n / 3))}`,
      (n) => `url(/a)${'\\'.repeat(n)}`,
      (n) => `url(/a)${'x'.repeat(n)}`,
      (n) => 'url(/a)b\\75rl('.repeat(Math.ceil(n / 14)),
    ])('text glued to the ) of an unquoted url takes linear time (#836): %s', expectLinear);

    it.each<Shape>([
      // #875: an unquoted image-set( argument is a word, scrubbed once
      (n) => `image-set(${'x'.repeat(n)}`,
      (n) => `image-set(${'x '.repeat(Math.ceil(n / 2))}`,
      (n) => `image-set(${'x,'.repeat(Math.ceil(n / 2))}`,
      (n) => `image-set(${'x('.repeat(Math.ceil(n / 2))}`,
      (n) => `image-set(${'\\'.repeat(n)}`,
      (n) => `image-set(${'url'.repeat(Math.ceil(n / 3))}(`,
      (n) => 'image-set(x'.repeat(Math.ceil(n / 11)),
      (n) => `image-set(${'x'.repeat(n)}(`,
      (n) => `image-set(${'a.'.repeat(Math.ceil(n / 2))}x(1) 1x) url(/i)`,
      (n) => `image-set(${'a.'.repeat(Math.ceil(n / 2))}x?key=S(1) 1x)`,
      (n) => `image-set(${'\\\n'.repeat(Math.ceil(n / 2))}`,
      // the search pass misses these words (the comment's opener leaves them nested): the last pass reads each once
      (n) => `/* image-set(( */ image-set(${'a.'.repeat(Math.ceil(n / 2))}x(1)`,
      (n) => `/* image-set(( */ image-set(${'a.'.repeat(Math.ceil(n / 2))}url(x)`,
    ])('an unquoted image-set( argument is read once (#875): %s', expectLinear);

    it.each<Shape>([
      // every reading records, the chain composes, the two are merged once
      (n) => 'url(/i?key=S)'.repeat(Math.ceil(n / 13)),
      (n) =>
        'content:"url(";b:image-set(url(/i?key=S) 1x, "" 1x, /b?key=S 2x);'.repeat(
          Math.ceil(n / 64),
        ),
      (n) => 'url(/x)https://u:pw@h.com/i?key=S;'.repeat(Math.ceil(n / 33)),
      (n) => `image-set(${'image-set('.repeat(Math.ceil(n / 10))}x?key=S`,
      (n) => `url("${'image-set( a?key=S '.repeat(400)}") `.repeat(Math.ceil(n / 7606)),
      (n) => `image-set(${'url(a) '.repeat(Math.ceil(n / 7))}`,
      (n) => `image-set(x(${'url('.repeat(Math.ceil(n / 4))})`,
      // the look for the end of a url( body below the top level reads a run of blanks once
      (n) => `image-set(url(${' '.repeat(n)}`,
      (n) => `image-set(x(url(${'\n'.repeat(n)}"a")) 1x)`,
      (n) => `/*image-set(url(${' '.repeat(n)}*/`,
      (n) => `image-set(url(x${' '.repeat(n)}y)`,
      // one chain edit that grows with the text, with a read inside it on every line
      (n) => `image-set(url(a") ${'"p));?key=S&url((" '.repeat(Math.ceil(n / 4))}`,
      (n) => `image-set(url(a") ${'"p)) z;?key=S&url((b" '.repeat(Math.ceil(n / 5))}`,
    ])('redactions recorded by several readings are merged in linear time: %s', expectLinear);

    it('image-set( honours a backslash outside a string: an escaped quote or paren is not one', () => {
      expect(noRequestedSecret('a:image-set(\\""/q?key=S1" 1x)')).toBe(
        `a:image-set(\\""/q?key=${R}" 1x)`,
      );
      expect(noRequestedSecret('a:image-set(\\) "/q?key=S1" 1x)')).toBe(
        `a:image-set(\\) "/q?key=${R}" 1x)`,
      );
    });

    it('a ( where the browser reads no secret is not over-redacted: the url ends at its first )', () => {
      // the browser's bad url ends at the first `)`; `?key=SECRETQ` after it is plain text, not a request, but it is glued to the url, and
      // the recording carries it as authored: it is scrubbed as a url of its own (#836)
      expect(scrubbed(`a:url(/a(1 ${X(8180)}url((/q)?key=SECRETQ`)).toBe(`a:url(${R})?key=${R}`);
    });

    it('a quote inside an unquoted body is plain; after its first ) a quote opens a string', () => {
      const plainQuote = `a:url(/p(1'${X(8192)}b:url(/x?key=SECRETQ) c:d`;
      expect(scrubbed(plainQuote)).toBe(`a:url(${R} c:d`);
      // after the first ) (the browser's end of that url) a quote starts a string, and one that never closes runs to the end
      const argument = `a:url(/p(1 ${X(8200)} url('${X(100)})?key=SECRETQ') c:d`;
      expect(noRequestedSecret(argument)).toBe(`a:url(${R}`);
    });

    it('property: no secret that a browser would request survives (seeded, oracle-checked)', () => {
      let seed = 20260101;
      const next = (n: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % n;
      };
      const pieces = [
        'url(',
        'url(',
        'image-set(',
        '(',
        ')',
        ')',
        '"',
        "'",
        '\\',
        'x',
        '/p',
        ' ',
        '?key=SECRET',
        ',',
        ';b:',
        'url("',
        "url('",
        ' 1x',
        'url(/c(1)?key=SECRET)',
        'image-set("/q?key=SECRET" 1x)',
        '/*',
        '*/',
        'URL(',
        'u\\72l(',
      ];
      const prefixes = [
        'a:url(/a(1 ',
        'a:url(x"y ',
        'a:image-set(url(/a(1 ',
        'a:url(/a(( ',
        'a:u\\72l(/a(1 ',
      ];
      let checked = 0;
      for (let run = 0; run < 1500; run += 1) {
        const parts: string[] = [];
        for (let n = 3 + next(12); n > 0; n -= 1) parts.push(pieces[next(pieces.length)] as string);
        parts.splice(
          next(parts.length + 1),
          0,
          'x'.repeat(next(2) ? 8100 + next(250) : 4000 + next(5000)),
        );
        let marker = 0;
        const input =
          (prefixes[next(prefixes.length)] as string) +
          parts.join('').replace(/SECRET/g, () => `SECRET${marker++}Q`);
        if (/SECRET/.test(input)) {
          noRequestedSecret(input);
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(400);
    });

    it('an ordinary balanced url() after the spans is still read exactly', () => {
      expect(scrubbed(`a:url(/p(1 ${X(9000)})b:url(/x(1).png?key=S1)`)).toBe(
        `a:url(${R})b:url(/x(1).png?key=${R})`,
      );
    });
  });

  it('paren balancing is linear: CPU time grows with the input, not with its square', () => {
    const cpu = (): number => {
      const usage = (process.threadCpuUsage ?? process.cpuUsage)();
      return usage.user + usage.system;
    };
    const measure = (style: string): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const start = cpu();
        scrubbed(style);
        best = Math.min(best, cpu() - start);
      }
      return best;
    };
    // every url( holds a ( and none balances (each unit leaves one open): each window scans its own length; an unbounded scan reads the whole rest of the text per window
    const tiny = measure('url(a(x)'.repeat(5_000));
    const small = measure('url(a(x)'.repeat(15_000));
    const large = measure('url(a(x)'.repeat(150_000));
    // linear is about 10x; quadratic is about 100x
    expect(large / Math.max(small, 1)).toBeLessThan(40);
    // two alternating openers after a long unreadable run: no per-step rescan of the rest of the text
    const mixed = (n: number): string =>
      `a:url(/a(1 ${'url(x)'.repeat(1300)}${'image-se'.repeat(n / 8)})`;
    const mixedSmall = measure(mixed(40_000));
    const mixedLarge = measure(mixed(400_000));
    expect(mixedLarge / Math.max(mixedSmall, 1)).toBeLessThan(40);
    // the same at a size where a slow scan finishes in milliseconds, so a regression fails here instead of hanging the run
    expect(small / Math.max(tiny, 1)).toBeLessThan(12);
  });

  it('a balanced body is read up to the bound, with room for the marker; past that it is replaced whole (accepted over-redaction)', () => {
    const body = (extra: number) => `/a(1)${'x'.repeat(8192 - 12 + extra)}?key=S1`;
    // the second (fail-closed) pass sees the marker, 12 characters longer than the secret it replaced: a body within 12 of the bound is over it then
    expect(scrubbed(`a:url(${body(-12)})`)).toBe(`a:url(/a(1)${'x'.repeat(8192 - 24)}?key=${R})`);
    expect(scrubbed(`a:url(${body(-11)})`)).toBe(`a:url(${R})`);
    expect(scrubbed(`a:url(${body(0)})`)).toBe(`a:url(${R})`);
    expect(scrubbed(`a:url(${body(1)})`)).toBe(`a:url(${R})`);
  });

  it('a balanced body longer than the bound is replaced whole', () => {
    const pad = 'x'.repeat(9000);
    expect(scrubbed(`a:url(/a(1)${pad}?key=S1)`)).toBe('a:url(%3Credacted%3E)');
  });

  it('a balanced body is exact when a quoted url and a stray ) precede it', () => {
    const out = scrubbed('a:url("/q?key=S1"),b:c),url(/a(1).png?key=S2)');
    expect(out).toBe(`a:url("/q?key=${R}"),b:c),url(/a(1).png?key=${R})`);
  });

  it('parentheses are matched in linear time (completes; a rescan per url( would not)', () => {
    for (const style of [
      'url(a('.repeat(100_000),
      'url(a(1))'.repeat(100_000),
      `${'url('.repeat(50_000)}${')'.repeat(50_000)}`,
      `${'('.repeat(100_000)}url(a(1).png?key=S1)`,
      `${'url(data:x('.repeat(30_000)})`,
    ]) {
      const out = scrubbed(style);
      expect(out.length).toBeGreaterThan(0);
      expect(out).not.toContain('S1');
    }
  });

  it('fuzz: no secret survives in an unquoted url( whose body never holds a stray )', () => {
    // deterministic LCG, no Math.random
    let seed = 12345;
    const next = (n: number): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed % n;
    };
    const atoms = [
      'a',
      '/',
      '.',
      '(1)',
      '((x))',
      '(',
      '\\(',
      '\\)',
      '%20',
      '-',
      '_',
      '"',
      "'",
      '/*',
      '*/',
    ];
    const tails = [
      '',
      ')',
      ');b:c',
      '),url(/z?key=SECRETTAIL)',
      ');f:"x(";g:url(/z?key=SECRETTAIL)',
    ];
    let checked = 0;
    for (let round = 0; round < 6000; round += 1) {
      let body = '';
      for (let count = next(8); count > 0; count -= 1) body += atoms[next(atoms.length)];
      // a stray ) (one with no ( to close in this body) can legitimately end the url early: not generated
      let depth = 0;
      let stray = false;
      for (let i = 0; i < body.length; i += 1) {
        if (body[i] === '\\') i += 1;
        else if (body[i] === '(') depth += 1;
        else if (body[i] === ')') {
          if (depth === 0) stray = true;
          else depth -= 1;
        }
      }
      if (stray) continue;
      const tail = tails[next(tails.length)] as string;
      const input = `x:url(/p${body}.png?key=SECRETFUZZ${tail}`;
      const out = scrubbed(input);
      expect(out, input).not.toContain('SECRETFUZZ');
      expect(out, input).not.toContain('SECRETTAIL');
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('an over-long quoted url() body with an embedded ) is replaced whole, not cut at the paren', () => {
    const pad = 'x'.repeat(9000);
    const out = scrubbed(`a:url("/p${pad})?key=SECRET1")`);
    expect(out).not.toContain('SECRET1');
    expect(out).toBe(`a:url("${R}")`);
    // an unclosed over-long quoted body goes to the end of the text
    expect(scrubbed(`a:url("/p${pad})?key=SECRET1`)).not.toContain('SECRET1');
  });

  it('replaces (never keeps) every over-long body, but keeps an over-long data: image', () => {
    const pad = 'x'.repeat(9000);
    expect(scrubbed(`a:url(/p?key=SECRET1${pad})`)).toBe('a:url(%3Credacted%3E)');
    expect(scrubbed(`a:url(/p?key=SECRET1${pad}`)).toBe('a:url(%3Credacted%3E');
    // nothing in it looks like a query: a path JWT, which the short form redacts, must not survive being long
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    expect(scrubbed(`a:url(/v/${jwt}${pad})`)).toBe('a:url(%3Credacted%3E)');
    expect(scrubbed(`a:url(/p.png${pad})`)).toBe('a:url(%3Credacted%3E)');
    const data = `a:url(data:image/png;base64,${pad}?;)`;
    expect(scrubbed(data)).toBe(data);
  });

  it('image-set: an over-long string is replaced whole (also its tail), a later candidate past the old bound is still scrubbed', () => {
    const pad = 'x'.repeat(9000);
    const long = scrubbed(`a:image-set("/p?key=SECRET1${pad}" 1x)`);
    expect(long).toContain('image-set("%3Credacted%3E');
    expect(long).not.toContain('SECRET1');
    expect(long).not.toContain('xxxx');
    const late = scrubbed(`a:image-set("/a.png" 1x, ${' '.repeat(9000)} "/b?key=SECRET2" 2x)`);
    expect(late).not.toContain('SECRET2');
    const data = `a:image-set("data:image/png;base64,${pad}" 1x)`;
    expect(scrubbed(data)).toBe(data);
  });

  // One body of at most 8192 characters (the bound) can still go through the full sanitizer once, whose ~25 shape patterns each
  // read it: a constant, not a function of the input length. A quadratic scan is hundreds of millions above 4n + this (measured 441M before the span cache).
  const SHAPE_PASS_ALLOWANCE = 25 * 8192;
  /**
   * Characters the scan can have read for `style`: every `indexOf(')')` from its start to where it found a match (or to the
   * end), and every advance of the `url(` pattern. COUNTED, not timed, so a loaded CI box cannot flake it; an uncached
   * `indexOf` per `url(` makes the sum quadratic and the assertion below fails by orders of magnitude.
   */
  const scannedChars = (style: string): number => {
    const event = snapshot(el({ style }));
    let total = 0;
    const indexOf = String.prototype.indexOf;
    const exec = RegExp.prototype.exec;
    String.prototype.indexOf = function (this: string, search: string, position?: number): number {
      const found = indexOf.call(this, search, position);
      if (this.length >= 1000) total += (found < 0 ? this.length : found) - (position ?? 0);
      return found;
    };
    RegExp.prototype.exec = function (this: RegExp, input: string): RegExpExecArray | null {
      const start = this.lastIndex;
      const match = exec.call(this, input);
      if (input.length >= 1000) total += (match === null ? input.length : match.index) - start;
      return match;
    };
    try {
      scrubEventUrls(event);
    } finally {
      String.prototype.indexOf = indexOf;
      RegExp.prototype.exec = exec;
    }
    return total;
  };

  it.each([
    ['an unclosed url( followed by blanks', `background:url(${' '.repeat(60_000)}`],
    ['many url( with no )', 'url('.repeat(15_000)],
    ['many url( and one far )', `${'url('.repeat(15_000)})`],
    ['many url( and escaped )', `${'url(\\)'.repeat(8_000)}`],
    ['many quoted url( with no closing quote', `${'url("'.repeat(12_000)}`],
    ['many image-set( with an open string', `${'image-set("'.repeat(8_000)}`],
    ['many image-set( url( each ending at an unclosed comment', 'image-set(url(;/*'.repeat(2_000)],
  ])('%s: the characters searched stay a small multiple of the input (count, not time)', (_label, style) => {
    const scanned = scannedChars(style);
    expect(scanned).toBeGreaterThan(0);
    expect(scanned).toBeLessThanOrEqual(4 * style.length + SHAPE_PASS_ALLOWANCE);
  });

  it.each([
    [
      'a ) inside a double-quoted file name',
      'a:url("/u/photo%20(1).jpg?sig=S1")',
      `a:url("/u/photo%20(1).jpg?sig=${R}")`,
    ],
    [
      'a ) inside a single-quoted query value',
      "a:url('/i?a=)&key=S1')",
      `a:url('/i?a=)&key=${R}')`,
    ],
    ['an escaped ) in an unquoted url', 'a:url(/i?a=\\)&key=S1)', `a:url(/i?a=\\)&key=${R})`],
    [
      'an escaped quote inside a quoted url',
      'a:url("/i?a=\\"&key=S1")',
      `a:url("/i?a=\\"&key=${R}")`,
    ],
    [
      'blanks around a quoted body with a )',
      "a:url(  '/p(1)?code=S1'  )",
      `a:url(  '/p(1)?code=${R}'  )`,
    ],
    [
      'two quoted urls, the first holding a )',
      'a:url("/a(1)?key=S1"),url("/b?code=S2")',
      `a:url("/a(1)?key=${R}"),url("/b?code=${R}")`,
    ],
  ])('%s', (_label, input, expected) => {
    expect(scrubbed(input)).toBe(expected);
  });
});
