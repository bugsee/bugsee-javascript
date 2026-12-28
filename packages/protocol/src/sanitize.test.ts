import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  contentTypeOf,
  gateNetworkBody,
  sanitizeBody,
  sanitizeHeaders,
  sanitizeJson,
  sanitizeParams,
} from './index';
import { expectLinearIn, LINEARITY_TEST_TIMEOUT_MS } from './linear-time.test-helper';
import { XML_ELEMENT } from './sanitize';
import { REDACTED } from './sensitive';

/** How `redactXml` drives XML_ELEMENT: a match with no `text` (an unterminated tail) is handed back unchanged. */
const replaceXmlElements = (
  body: string,
  replace: (tag: string, attrs: string, text: string) => string,
): string =>
  body.replace(XML_ELEMENT, (match, tag: string, attrs: string, text?: string) =>
    text === undefined ? match : replace(tag, attrs, text),
  );

import type { NetworkEvent } from './wire';

// The linearity guard lives in `./linear-time.test-helper` — see its header for why it asserts a
// ratio rather than a wall-clock budget, and why building the input is not part of the measurement.

const R = '<redacted>';
const GH = `ghp_${'a'.repeat(36)}`;

/** Build a minimal NetworkEvent with the given `custom` payload for the body-gate tests. */
function evt(custom: NetworkEvent['custom']): NetworkEvent {
  return {
    timestamp: 0,
    id: 'i',
    sequence: 's',
    mechanism: 'fetch',
    url: 'https://x/y',
    method: 'POST',
    type: 'complete',
    custom,
  };
}

describe('sanitizeHeaders', () => {
  it('redacts the value of a sensitive header, preserving its name/casing', () => {
    expect(sanitizeHeaders({ Authorization: 'Bearer x', Cookie: 'a=b' })).toEqual({
      Authorization: R,
      Cookie: R,
    });
  });

  it('shape-scans non-sensitive header values and leaves clean ones', () => {
    expect(sanitizeHeaders({ 'X-Trace': GH, 'Content-Type': 'application/json' })).toEqual({
      'X-Trace': R,
      'Content-Type': 'application/json',
    });
  });

  it('does not mutate the header input', () => {
    const input = { Authorization: 'Bearer x' };
    sanitizeHeaders(input);
    expect(input).toEqual({ Authorization: 'Bearer x' });
  });

  it('keeps a __proto__ header as own data (no prototype pollution / value loss)', () => {
    const out = sanitizeHeaders(JSON.parse('{"__proto__":"x","Accept":"*/*"}')) as Record<
      string,
      unknown
    >;
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe('x');
    expect(out.Accept).toBe('*/*');
  });

  it('threads the creditCards option into the header shape pass', () => {
    // CC shape is off by default; only redacts a non-sensitive header value when the option is on.
    expect(sanitizeHeaders({ 'X-Card': '5555555555554444' })).toEqual({
      'X-Card': '5555555555554444',
    });
    expect(sanitizeHeaders({ 'X-Card': '5555555555554444' }, { creditCards: true })).toEqual({
      'X-Card': R,
    });
  });
});

describe('sanitizeHeaders — a non-string value must not throw', () => {
  // `redactShapes` calls `value.length` then `value.replace`. A number throws, the throw is swallowed by
  // MultiKeyEmitterBase's dispatch, and the WHOLE network entry disappears — request headers and request
  // body both. Reachable because xhr-interceptor stored the `setRequestHeader` argument raw, where the
  // fetch and node:http interceptors both String()-coerce it. One `setRequestHeader('X-Count', 42)` — which
  // the browser itself coerces without complaint — silently deleted the request half of every such report.
  it.each([
    ['number', 42, '42'],
    ['boolean', true, 'true'],
    ['array', [1, 2], '1,2'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['object', { a: 1 }, '[object Object]'],
  ])('coerces a %s header value instead of throwing', (_label, value, expected) => {
    const headers = { 'X-Odd': value } as unknown as Record<string, string>;
    expect(() => sanitizeHeaders(headers)).not.toThrow();
    expect(sanitizeHeaders(headers)['X-Odd']).toBe(expected);
  });

  it('still redacts a sensitive header whose value is not a string', () => {
    const headers = { authorization: 12345 } as unknown as Record<string, string>;
    expect(sanitizeHeaders(headers).authorization).toBe('<redacted>');
  });

  it('does not throw on a value that cannot be coerced at all', () => {
    // `String(x)` is not total. A null-prototype object, or one with a throwing `Symbol.toPrimitive`,
    // throws — and a throw here deletes the entry, which is the exact thing the coercion exists to stop.
    for (const hostile of [
      Object.create(null),
      {
        toString() {
          throw new Error('hostile');
        },
      },
      {
        [Symbol.toPrimitive]() {
          throw new Error('hostile');
        },
      },
    ]) {
      const headers = { 'X-H': hostile } as unknown as Record<string, string>;
      expect(() => sanitizeHeaders(headers)).not.toThrow();
      expect(sanitizeHeaders(headers)['X-H']).toBe('<redacted>'); // fails closed
    }
  });
});

describe('contentTypeOf — the shared accessor coerces', () => {
  it('returns a string for a non-string Content-Type', () => {
    // Both consumers assume a string and both throw on a number: `sanitizeBody` via `.toLowerCase()`,
    // `gateNetworkBody` via `.trim()`. Either throw is swallowed by the emitter and deletes the network
    // entry. Fixing only sanitizeBody's caller left the gate crashing, so the guard lives in the accessor.
    expect(contentTypeOf({ 'Content-Type': 42 } as unknown as Record<string, string>)).toBe('42');
    expect(() =>
      gateNetworkBody(
        evt({ headers: { 'Content-Type': 42 } as unknown as Record<string, string>, body: 'x' }),
        {
          maxBytes: 100,
          captureWithoutType: false,
        },
      ),
    ).not.toThrow();
    expect(() =>
      sanitizeBody(
        'password=x',
        contentTypeOf({ 'Content-Type': 42 } as unknown as Record<string, string>),
      ),
    ).not.toThrow();
  });

  it('still returns undefined when the header is absent', () => {
    expect(contentTypeOf({ Accept: '*/*' })).toBeUndefined();
    expect(contentTypeOf(undefined)).toBeUndefined();
  });
});

describe('sanitizeParams — a non-string value must not throw either', () => {
  it('coerces rather than throwing, like its sibling', () => {
    // The defense added to `sanitizeHeaders` was not swept to its structural peer, which reaches
    // `redactShapes` by the identical route.
    const params = { count: 42, ok: true } as unknown as Record<string, string>;
    expect(() => sanitizeParams(params)).not.toThrow();
    expect(sanitizeParams(params)).toEqual({ count: '42', ok: 'true' });
  });

  it('still redacts a sensitive key whose value is not a string', () => {
    expect(sanitizeParams({ token: 42 } as unknown as Record<string, string>).token).toBe(
      '<redacted>',
    );
  });
});

describe('sanitizeParams', () => {
  it('redacts sensitive keys and shape-scans other values', () => {
    expect(sanitizeParams({ password: 'hunter2', note: 'sk_live_x', q: 'hello' })).toEqual({
      password: R,
      note: R,
      q: 'hello',
    });
  });

  it('keeps a __proto__ param as own data (no prototype pollution / value loss)', () => {
    const out = sanitizeParams(JSON.parse('{"__proto__":"x","q":"ok"}')) as Record<string, unknown>;
    // own data property, not dropped by the prototype setter (which would happen on a plain {})
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe('x');
    expect(out.q).toBe('ok');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('threads the creditCards option into the params shape pass', () => {
    expect(sanitizeParams({ note: '5555555555554444' }, { creditCards: true })).toEqual({
      note: R,
    });
  });
});

describe('sanitizeJson', () => {
  it('redacts sensitive keys and recurses into objects', () => {
    expect(sanitizeJson({ token: 'x', user: { name: 'a', secret: 's' } })).toEqual({
      token: R,
      user: { name: 'a', secret: R },
    });
  });

  it('recurses into arrays and shape-scans string values', () => {
    expect(sanitizeJson({ items: [GH, 'ok'] })).toEqual({ items: [R, 'ok'] });
  });

  it('recurses into objects nested inside arrays and leaves non-string elements', () => {
    expect(sanitizeJson([{ token: 'x' }, 42])).toEqual([{ token: R }, 42]);
  });

  it('threads the creditCards option into the recursive shape pass', () => {
    expect(sanitizeJson({ note: '5555555555554444' }, { creditCards: true })).toEqual({ note: R });
  });

  it('leaves non-string primitives unchanged', () => {
    expect(sanitizeJson({ n: 1, b: true, z: null })).toEqual({ n: 1, b: true, z: null });
  });

  it('shape-scans a bare string', () => {
    expect(sanitizeJson('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.dozjgNryP4J3jVmNHl0w5N')).toBe(
      `jwt ${R}`,
    );
  });

  it('keeps a __proto__ key as own data without polluting any prototype', () => {
    const out = sanitizeJson(JSON.parse('{"__proto__": {"polluted": true}, "a": "ok"}')) as Record<
      string,
      unknown
    >;
    expect(out.a).toBe('ok');
    expect(out.polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('does not mutate the JSON input', () => {
    const input = { token: 'x', nested: { secret: 's' } };
    sanitizeJson(input);
    expect(input).toEqual({ token: 'x', nested: { secret: 's' } });
  });

  it('replaces the ENTIRE value under a sensitive key with the marker, whatever its type', () => {
    // I briefly changed this to walk the subtree and redact each leaf, so a report could show which fields
    // existed. That was wrong on three independent counts, all found in review:
    //
    //  1. It opened a redaction BYPASS. Walking recurses; a deep body throws RangeError; `sanitizeBody`'s
    //     catch falls to the textual passes; and `JSON_PAIR` cannot match `"password":{` because its value
    //     alternative excludes `{`. Measured: safe at every depth before, leaking from ~4000 deep after.
    //  2. KEY NAMES became a leak channel. `{"tokens":{"eyJhbGciOiJIUzI1NiJ9.abc":true}}` emits the token,
    //     because the token IS the key. Maps keyed by a secret or an identifier are ordinary.
    //  3. It broke Android parity, which is a binding requirement. `NetworkDataSanitizer` does
    //     `obj.put(key, REDACTED_VALUE)` unconditionally, and the contract requires the sanitizer's
    //     output be byte-identical to mobile.
    //
    // Plus `{"token":{}}` came back as `{"token":{}}` — the marker vanished entirely.
    //
    // The diagnostic complaint that motivated the change is real and is ACCEPTED as the cost: inside a
    // subtree the app itself labelled `password`/`token`/`secret`, nothing survives. Showing which fields
    // existed would need a shape SUMMARY (key count, types) rather than key names, and a backend contract.
    expect(sanitizeJson({ shipping: { carrier: 'UPS', tracking: '1Z9' } })).toEqual({
      shipping: R,
    });
    expect(sanitizeJson({ token: ['a', 'b'] })).toEqual({ token: R });
    expect(sanitizeJson({ password: { pin: 1234, ok: true } })).toEqual({ password: R });
    expect(sanitizeJson({ token: {} })).toEqual({ token: R }); // the marker never disappears
    expect(sanitizeJson({ token: [] })).toEqual({ token: R });
    expect(sanitizeJson({ password: true, token: 42, secret: null })).toEqual({
      password: R,
      token: R,
      secret: R,
    });
  });

  it('never lets a key name inside a sensitive subtree reach the output', () => {
    const out = JSON.stringify(sanitizeJson({ tokens: { 'eyJhbGciOiJIUzI1NiJ9.abc': true } }));
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(
      JSON.stringify(sanitizeJson({ credentials: { 'alice@corp.example': 'p1' } })),
    ).not.toContain('alice@corp.example');
  });

  it('does not leak a deep body through a RangeError', () => {
    // Walking the subtree made this throw out of `sanitizeJson`, and `sanitizeBody`'s catch then shipped
    // the body verbatim. Terminating at the sensitive key means the depth is never reached.
    let deep = '{"inner":"SECRETVALUE"}';
    for (let i = 0; i < 12_000; i += 1) {
      deep = `{"a":${deep}}`;
    }
    expect(sanitizeBody(`{"password":${deep}}`, 'application/json')).not.toContain('SECRETVALUE');
  });
});

describe('sanitizeBody — JSON that does not parse', () => {
  // The textual fallbacks are structurally incapable of reading JSON: `redactFormBody` returns early (no
  // `=`) and `redactSensitiveColonLines`'s HEADER_TOKEN rejects `{"password"` as a field name. So a body
  // that LOOKS like JSON but fails JSON.parse got ZERO redaction — not partial, none.
  it.each([
    [
      'NaN (Python json.dumps allow_nan — Flask/FastAPI + numpy/pandas)',
      '{"password":"hunter2","score":NaN}',
    ],
    ['Infinity', '{"password":"hunter2","r":Infinity}'],
    ['trailing comma', '{\n  "password": "hunter2",\n}'],
    ['single quotes around the value', '{"password": \'hunter2\'}'],
    ['truncated mid-document', '{"a":1,"password":"hunter2"'],
  ])('redacts a sensitive key in unparseable JSON — %s', (_label, body) => {
    const out = sanitizeBody(body, 'application/json');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('redacted');
  });

  it('redacts an unquoted value too', () => {
    expect(sanitizeBody('{"api_key":abc123,"n":NaN}', 'application/json')).not.toContain('abc123');
  });

  it('redacts a secret nested past the recursion limit', () => {
    // Deep nesting makes JSON.parse (or the recursive walk) throw RangeError; the catch then handed the
    // body to passes that cannot read JSON, so it shipped verbatim. The textual JSON pass closes it — this
    // pins that, because nothing else asserts the deep case and it was closed as a side effect.
    for (const depth of [500, 3000, 6000]) {
      let body = '{"password":"LEAKED"}';
      for (let i = 0; i < depth; i += 1) {
        body = `{"a":${body}}`;
      }
      expect(sanitizeBody(body, 'application/json'), `depth ${depth}`).not.toContain('LEAKED');
    }
  });

  it('leaves non-sensitive keys in unparseable JSON byte-for-byte alone', () => {
    const body = '{"city":"NY","score":NaN}';
    expect(sanitizeBody(body, 'application/json')).toBe(body);
  });

  it('changes only the value’s bytes, keeping the original separator', () => {
    expect(sanitizeBody('{\n  "password" :  "hunter2",\n  "n": NaN\n}', 'application/json')).toBe(
      '{\n  "password" :  "<redacted>",\n  "n": NaN\n}',
    );
  });

  it('reaches a secret nested inside an object or array', () => {
    // An unquoted-value alternative that admits `{` swallows the nested object as the OUTER key's value,
    // moving lastIndex past the nested secret entirely.
    expect(sanitizeBody('{"outer":{"password":"p"},"n":NaN}', 'application/json')).toBe(
      '{"outer":{"password":"<redacted>"},"n":NaN}',
    );
    expect(sanitizeBody('{"arr":[{"token":"t"}],"n":NaN}', 'application/json')).toBe(
      '{"arr":[{"token":"<redacted>"}],"n":NaN}',
    );
  });

  it(
    'stays linear on hostile JSON-shaped input',
    () => {
      // The unanchored form of this pattern put a candidate start at every `"` — 16 ms at 8 KB, 227 ms at
      // 32 KB. I wrote it that way first, in the same review pass that fixed exactly this defect one file
      // over, which is why it now has a test rather than a comment.
      const build = (n: number): string => `{"${'\\"'.repeat(n)}`; // escaped quotes, never closed
      expectLinearIn(
        build,
        (body) => {
          sanitizeBody(body, 'application/json');
        },
        128_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );

  it('does not apply the JSON pass to a body that is not JSON-shaped', () => {
    // The pass is gated on the JSON branch; prose quoting `"password": x` in a text body is not a document.
    const prose = 'the docs say "password": is required';
    expect(sanitizeBody(prose, 'text/plain')).toBe(prose);
  });
});

describe('sanitizeBody — a sensitive key wrapped in whitespace and quotes together', () => {
  // `.trim()` ran BEFORE the quote strip and removed only ONE quote per side, so any combination that
  // left whitespace inside the quotes still failed the shape gate and shipped the value.
  it.each([
    ['space inside double quotes', '" password "=hunter2'],
    ['space inside single quotes', "' password '=hunter2"],
    ['doubled quotes', '""password""=hunter2'],
    ['quote then space', '" password"=hunter2'],
    ['tab inside quotes', '"\tpassword"=hunter2'],
  ])('redacts %s', (_label, body) => {
    expect(sanitizeBody(body, 'text/plain')).not.toContain('hunter2');
  });

  it('still refuses bracket- and backtick-wrapped keys — those are prose, not form fields', () => {
    // FORM_KEY deliberately excludes markup characters. Treating `<password>=x` as a field would read a
    // template placeholder or a doc snippet as a credential, which is the class that destroyed bodies.
    for (const body of ['`password`=hunter2', '{password}=hunter2', '<password>=hunter2']) {
      expect(sanitizeBody(body, 'text/plain')).toBe(body);
    }
  });
});

describe('sanitizeBody — the colon pass preserves CRLF', () => {
  it('keeps the `\\r` of a CRLF line it redacts', () => {
    // The same defect the NDJSON path was fixed for, one function over: `split('\n')` leaves the `\r` at
    // the end of the line, and rebuilding from `line.slice(0, colon + 1)` drops it. STOMP frames are CRLF
    // by spec, so the uploaded body stopped matching the bytes on the wire.
    expect(sanitizeBody('passcode: s3cret\r\nhost: h\r\n', 'text/plain')).toBe(
      'passcode:<redacted>\r\nhost: h\r\n',
    );
  });

  it('leaves a bare-LF body on LF', () => {
    expect(sanitizeBody('passcode: s3cret\nhost: h\n', 'text/plain')).toBe(
      'passcode:<redacted>\nhost: h\n',
    );
  });
});

describe('sanitizeBody — JSON-shaped bodies that are not JSON at all', () => {
  it.each([
    ['Python str(dict) / repr', "{'password': 'hunter2', 'n': 1}"],
    ['JS object literal / JSON5', '{password: "hunter2"}'],
    ['single-quoted key, double-quoted value', '{\'password\': "hunter2"}'],
  ])('redacts a sensitive key in %s', (_label, body) => {
    // `JSON_PAIR` requires a DOUBLE-quoted key, so these got nothing. A Python service logging
    // `str(request.form)` and a JS console dump are both ordinary captured-body shapes.
    const out = sanitizeBody(body, 'application/json');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('redacted');
  });

  it('leaves a non-sensitive single-quoted body byte-for-byte alone', () => {
    const body = "{'city': 'NY', 'n': 1}";
    expect(sanitizeBody(body, 'application/json')).toBe(body);
  });

  it('re-emits the key in the quoting style it arrived in', () => {
    expect(sanitizeBody("{'password': 'hunter2'}", 'application/json')).toBe(
      "{'password': '<redacted>'}",
    );
    expect(sanitizeBody('{password: "hunter2"}', 'application/json')).toBe(
      '{password: "<redacted>"}',
    );
  });

  it(
    'stays linear after admitting single-quoted and bare keys',
    () => {
      // Two new alternatives went into a pattern whose UNANCHORED form was quadratic. Measured across eight
      // adversarial shapes (unterminated quotes of both kinds, bare idents, dense commas/colons/braces):
      // 1 MB worst case 8 ms. This pins the two that exercise the new branches.
      // Each shape keeps the size it was originally written with: a single shared size silently changed
      // how much work two of them do.
      // The control for each shape: the same parser, the same size, on input it handles normally.
      const benign = (n: number): string =>
        `{${'"k":1,'.repeat(Math.max(1, Math.round(n / 3)))}"z":1}`;
      for (const [build, size] of [
        [(n: number): string => `{'${"\\'".repeat(n)}`, 128_000],
        [(n: number): string => `{${'ab,'.repeat(n)}`, 80_000],
      ] as const) {
        expectLinearIn(
          build,
          (body) => {
            sanitizeBody(body, 'application/json');
          },
          size,
          benign,
        );
      }
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

describe('sanitizeBody — XML', () => {
  // Multipart got a structural reader; XML did not, and it is a far more common enterprise wire format
  // than STOMP — which DOES have one. `<password>hunter2</password>` has no `=` for the form pass, and the
  // colon pass's HEADER_TOKEN rejects `<password>` as a field name, so every textual pass missed it.
  it.each([
    ['element text', '<login><password>hunter2</password></login>'],
    ['SOAP-ish namespaced tag', '<s:Body><s:Password>hunter2</s:Password></s:Body>'],
    ['mixed case tag', '<Login><Password>hunter2</Password></Login>'],
    ['tag with attributes', '<cred type="basic"><password lang="en">hunter2</password></cred>'],
    ['attribute value', '<user name="bob" password="hunter2"/>'],
    ['single-quoted attribute', "<user password='hunter2'/>"],
    ['xml declaration', '<?xml version="1.0"?><r><api_key>hunter2</api_key></r>'],
    ['whitespace around text', '<r><token>\n  hunter2\n</token></r>'],
  ])('redacts a sensitive %s', (_label, body) => {
    const out = sanitizeBody(body, 'application/xml');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('redacted');
  });

  it('leaves non-sensitive XML byte-for-byte alone', () => {
    for (const body of [
      '<order><city>New York</city><qty>3</qty></order>',
      '<a href="https://x.io/y">link</a>',
      '<r><note>the password field is required</note></r>',
    ]) {
      expect(sanitizeBody(body, 'application/xml')).toBe(body);
    }
  });

  it('keeps the surrounding markup intact', () => {
    expect(sanitizeBody('<login><password>hunter2</password></login>', 'text/xml')).toBe(
      '<login><password>&lt;redacted&gt;</password></login>',
    );
    expect(sanitizeBody('<user name="bob" password="hunter2"/>', 'text/xml')).toBe(
      '<user name="bob" password="&lt;redacted&gt;"/>',
    );
  });

  it('does not turn indentation into a marker when a sensitive tag holds ELEMENTS', () => {
    // A sensitive tag whose content is child elements has whitespace-only text after its open tag. Without
    // the whitespace guard that indentation becomes `<redacted>`, producing a document whose structure the
    // SDK invented — and the nested values are still handled on their own iteration.
    const body =
      '<credentials>\n  <user>bob</user>\n  <password>hunter2</password>\n</credentials>';
    const out = sanitizeBody(body, 'application/xml');
    expect(out).toContain('<user>bob</user>'); // untouched, and its indentation intact
    expect(out).not.toContain('hunter2');
    expect(out).toBe(
      '<credentials>\n  <user>bob</user>\n  <password>&lt;redacted&gt;</password>\n</credentials>',
    );
  });

  it('reaches XML sent under an unhelpful Content-Type, by shape', () => {
    expect(sanitizeBody('<login><password>hunter2</password></login>', 'text/plain')).not.toContain(
      'hunter2',
    );
  });

  it('the element scan agrees with the single regex it replaced, match for match', () => {
    // The ORACLE is the former `XML_ELEMENT` regex, which CodeQL flagged as quadratic. The scan has to
    // hand the callback exactly the (tag, attrs, text) triples `String.replace` did, in the same order,
    // and leave everything between matches untouched.
    const ORACLE = /<([A-Za-z_][\w.:-]*)((?:[\s/][^>]*)?)>([^<]*)/g;
    const render = (tag: string, attrs: string, text: string): string =>
      `[${tag}|${attrs}|${text}]`;
    const parts = [
      '<',
      '>',
      '</',
      '/>',
      'a',
      'Z',
      '_',
      '1',
      '.',
      ':',
      '-',
      ' ',
      '\t',
      '\n',
      '\u00a0',
      '/',
      '=',
      '"',
      'x',
      '<pw ',
      '<a>',
    ];
    let seed = 0x1b873593;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let matched = 0;
    for (let i = 0; i < 20_000; i += 1) {
      let body = '';
      const length = 1 + Math.floor(random() * 14);
      for (let j = 0; j < length; j += 1) {
        body += parts[Math.floor(random() * parts.length)];
      }
      const expected = body.replace(ORACLE, (_m, tag: string, attrs: string, text: string) =>
        render(tag, attrs, text),
      );
      if (expected !== body) {
        matched += 1;
      }
      expect(replaceXmlElements(body, render), JSON.stringify(body)).toBe(expected);
    }
    // The corpus has to exercise both outcomes, or agreement proves nothing.
    expect(matched).toBeGreaterThan(1_000);
    expect(matched).toBeLessThan(19_000);
  });

  it('the element scan reads attributes, `/` and whitespace boundaries and an unterminated tail', () => {
    const seen: string[] = [];
    const record = (tag: string, attrs: string, text: string): string => {
      seen.push(`${tag}|${attrs}|${text}`);
      return '#';
    };
    expect(replaceXmlElements('pre<a x="1">t<b/>u<c\u00a0>v<1>w<d<e <f>g<h i', record)).toBe(
      'pre###<1>w<d#<h i',
    );
    // `<1` and `<d<` are not opens; `<e` swallows `<f` as attribute text up to the first `>`, as
    // `[^>]*` did; `<h i` never reaches a `>`, so it comes back unchanged.
    expect(seen).toEqual(['a| x="1"|t', 'b|/|u', 'c|\u00a0|v', 'e| <f|g']);
    expect(replaceXmlElements('', record)).toBe('');
    expect(replaceXmlElements('no markup', record)).toBe('no markup');
  });

  it('hands an unterminated trailing tag back unchanged, after redacting what came before it', () => {
    expect(sanitizeBody('<r><token>hunter2</token><a b="1"', 'application/xml')).toBe(
      '<r><token>&lt;redacted&gt;</token><a b="1"',
    );
    expect(sanitizeBody('<r><token>hunter2</token><password', 'application/xml')).toBe(
      '<r><token>&lt;redacted&gt;</token><password',
    );
  });

  it('does not read HTML prose as XML fields', () => {
    // The pass is keyed on the TAG NAME being sensitive, so ordinary markup is untouched.
    const html = '<p>Enter your password below</p><div class="pin">3</div>';
    expect(sanitizeBody(html, 'text/html')).toBe(html);
  });

  it(
    'stays linear on hostile XML-shaped input',
    () => {
      // The control: well-formed markup of the same size, through the same pass.
      const benign = (n: number): string =>
        `<r>${'<a>x</a>'.repeat(Math.max(1, Math.round(n / 8)))}</r>`;
      for (const [build, size] of [
        [(n: number): string => `<${'a'.repeat(n)}`, 200_000], // an unterminated tag
        [(n: number): string => '<a>'.repeat(n), 80_000], // many opens, never closed
        [(n: number): string => `<a ${'b="c" '.repeat(n)}>`, 60_000], // one tag, very many attributes
        // Many opens that each START an attribute list and never reach a `>` (CodeQL js/polynomial-redos):
        // the single regex scanned to end-of-string from every `<`.
        [(n: number): string => '<A\t'.repeat(n), 60_000],
      ] as const) {
        expectLinearIn(
          build,
          (body) => {
            sanitizeBody(body, 'application/xml');
          },
          size,
          benign,
        );
      }
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

describe('sanitizeBody — multipart/form-data', () => {
  const mk = (name: string, value: string) =>
    `------X\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n------X--`;

  it('redacts a sensitive part value, leaving the framing byte-exact', () => {
    // The value sits alone after a blank line with no `=` and no `:`, and the part header's own key
    // (Content-Disposition) is not sensitive, so every textual pass missed it entirely.
    //
    // Asserted whole, not with `not.toContain`: the CRLF before the closing boundary is FRAMING. Dropping
    // it still passes a "secret is gone" check while producing a body no multipart parser can read.
    expect(sanitizeBody(mk('password', 'hunter2'), 'multipart/form-data; boundary=----X')).toBe(
      '------X\r\nContent-Disposition: form-data; name="password"\r\n\r\n<redacted>\r\n------X--',
    );
  });

  it('leaves a non-sensitive part untouched, boundaries and CRLFs intact', () => {
    const body = mk('city', 'New York');
    expect(sanitizeBody(body, 'multipart/form-data; boundary=----X')).toBe(body);
  });

  it('redacts only the sensitive part in a multi-part body', () => {
    const body =
      `------X\r\nContent-Disposition: form-data; name="user"\r\n\r\nbob\r\n` +
      `------X\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n------X--`;
    const out = sanitizeBody(body, 'multipart/form-data; boundary=----X');
    expect(out).toContain('bob');
    expect(out).not.toContain('hunter2');
  });

  it('handles a quoted boundary parameter', () => {
    const out = sanitizeBody(mk('password', 'hunter2'), 'multipart/form-data; boundary="----X"');
    expect(out).not.toContain('hunter2');
  });

  it('falls back to sniffing the delimiter when the Content-Type carries no boundary', () => {
    expect(sanitizeBody(mk('password', 'hunter2'), 'multipart/form-data')).not.toContain('hunter2');
  });

  it('still runs the form and colon passes on the OTHER parts', () => {
    // REGRESSION. `redactMultipart` returned early whenever it changed anything, so redacting one part
    // switched the form and colon passes off for the whole body — redacting one secret UN-redacted
    // another. The pre-commit build caught the `api_key:` line via the colon pass; this build shipped it.
    const body =
      `------X\r\nContent-Disposition: form-data; name="password"\r\n\r\np@ssw0rd\r\n` +
      `------X\r\nContent-Disposition: form-data; name="metadata"\r\n\r\napi_key: sk_test_LEAKED\r\n` +
      `------X\r\nContent-Disposition: form-data; name="opts"\r\n\r\ntoken=SECOND_SECRET\r\n------X--`;
    const out = sanitizeBody(body, 'multipart/form-data; boundary=----X');
    expect(out).not.toContain('p@ssw0rd'); // the part-name pass
    expect(out).not.toContain('sk_test_LEAKED'); // the colon pass, on a sibling part
    expect(out).not.toContain('SECOND_SECRET'); // the form pass, on a sibling part
  });

  it('shape-scans a multipart part with a non-sensitive name', () => {
    // Every other multipart test uses a key-NAME secret, so nothing pinned that the shape pass reaches
    // multipart at all. A JWT in a part called `note` has no key to match on.
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.dozjgNryP4J3jVmNHl0w5N';
    const body = `------X\r\nContent-Disposition: form-data; name="note"\r\n\r\n${jwt}\r\n------X--`;
    expect(sanitizeBody(body, 'multipart/form-data; boundary=----X')).not.toContain(jwt);
  });

  it.each([
    ['filename before name', 'filename="a.txt"; name="password"'],
    ['unquoted name', 'name=password'],
    ['single-quoted name', "name='password'"],
  ])('finds the part name when written as %s', (_label, disposition) => {
    // `/name="([^"]*)"/ ` matched INSIDE `filename="a.txt"`, captured `a.txt`, found it non-sensitive and
    // shipped the value. RFC 7578 does not mandate parameter order, and unquoted tokens are legal.
    const body = `------X\r\nContent-Disposition: form-data; ${disposition}\r\n\r\nhunter2\r\n------X--`;
    expect(sanitizeBody(body, 'multipart/form-data; boundary=----X')).not.toContain('hunter2');
  });

  it('handles parts separated by bare LF, leaving the framing byte-exact', () => {
    // `indexOf('\r\n\r\n')` skipped the part entirely, so the value shipped. Asserted WHOLE, not with
    // `not.toContain`: a fixed 4-character gap on a 2-character separator eats the first two bytes of the
    // value, which still removes the secret and still passes a "secret is gone" check.
    const body = `------X\nContent-Disposition: form-data; name="password"\n\nhunter2\n------X--`;
    expect(sanitizeBody(body, 'multipart/form-data; boundary=----X')).toBe(
      `------X\nContent-Disposition: form-data; name="password"\n\n<redacted>\n------X--`,
    );
  });

  it('does not destroy a body whose declared boundary never appears', () => {
    // The `parts.length < 2` guard had no test: without it the whole body is read as one part and
    // everything after the first blank line is replaced.
    const body = 'Content-Disposition: form-data; name="token"\r\n\r\nline1\r\nline2\r\nline3';
    const out = sanitizeBody(body, 'multipart/form-data; boundary=----ABSENT');
    expect(out).toContain('line2');
    expect(out).toContain('line3');
  });

  it('falls through to the textual passes when the declared boundary is absent from the body', () => {
    // A mislabelled body must still get the form/colon/shape passes, not be handed to a multipart reader
    // that finds nothing and reports success.
    expect(sanitizeBody('password=hunter2', 'multipart/form-data; boundary=----X')).toBe(
      'password=%3Credacted%3E',
    );
  });

  it('does not read a `--` prefixed body with no CRLF as multipart', () => {
    // `body.indexOf('\r\n')` is -1 here, and `slice(0, -1)` would make a delimiter of the whole body minus
    // its last character — matching nothing, or worse, splitting on near-arbitrary text.
    expect(sanitizeBody('--just a dashed line, password=hunter2', 'text/plain')).toBe(
      '--just a dashed line, password=%3Credacted%3E',
    );
  });
});

describe('sanitizeBody', () => {
  it('redacts sensitive keys in an application/json body and re-serializes', () => {
    expect(sanitizeBody('{"password":"hunter2","q":"hi"}', 'application/json')).toBe(
      `{"password":"${R}","q":"hi"}`,
    );
  });

  it('treats a Content-Type with a charset suffix as JSON (case-insensitively)', () => {
    expect(sanitizeBody('{"token":"x"}', 'Application/JSON; charset=utf-8')).toBe(
      `{"token":"${R}"}`,
    );
  });

  it('key-redacts text/json bodies (legacy JSON media type)', () => {
    expect(sanitizeBody('{"password":"x"}', 'text/json')).toBe(`{"password":"${R}"}`);
  });

  it('key-redacts RFC 6839 +json structured-syntax suffix bodies', () => {
    // application/vnd.api+json (JSON:API), application/ld+json, application/problem+json, … are JSON.
    expect(sanitizeBody('{"password":"x"}', 'application/vnd.api+json')).toBe(
      `{"password":"${R}"}`,
    );
    expect(sanitizeBody('{"token":"x"}', 'application/problem+json; charset=utf-8')).toBe(
      `{"token":"${R}"}`,
    );
  });

  it('trims surrounding whitespace around the media type', () => {
    expect(sanitizeBody('{"token":"x"}', '  application/json  ')).toBe(`{"token":"${R}"}`);
  });

  it('key-redacts a JSON-SHAPED body whatever the media type claims', () => {
    // The type gate alone left AWS SDK v3 traffic (`application/x-amz-json-1.1`) and ndjson in the clear,
    // because the textual passes cannot read JSON at all. A label must never buy LESS redaction than the
    // content earns, so the shape decides too.
    expect(sanitizeBody('{"password":"x"}', 'application/json5')).toBe(`{"password":"${R}"}`);
    expect(sanitizeBody('{"Password":"hunter2"}', 'application/x-amz-json-1.1')).toBe(
      `{"Password":"${R}"}`,
    );
    expect(sanitizeBody('{"token":"t"}', 'text/plain')).toBe(`{"token":"${R}"}`);
  });

  it('degrades to the shape pass when a JSON body fails to parse (never throws)', () => {
    // Not valid JSON, but a JSON content-type: must not throw — falls back to redactShapes.
    expect(sanitizeBody(`not json ${GH}`, 'application/json')).toBe(`not json ${R}`);
  });

  it('shape-scans a non-JSON body (text/plain) that has no key=value structure', () => {
    expect(sanitizeBody(`hello ${GH} world`, 'text/plain')).toBe(`hello ${R} world`);
  });

  it('shape-scans a body with no Content-Type', () => {
    expect(sanitizeBody(`leak ${GH}`, undefined)).toBe(`leak ${R}`);
  });

  it('threads the creditCards option into the JSON path', () => {
    expect(
      sanitizeBody('{"note":"5555555555554444"}', 'application/json', { creditCards: true }),
    ).toBe(`{"note":"${R}"}`);
    // Off by default → the CC number survives the JSON path.
    expect(sanitizeBody('{"note":"5555555555554444"}', 'application/json')).toBe(
      '{"note":"5555555555554444"}',
    );
  });

  it('threads the creditCards option into the shape (non-JSON) path', () => {
    expect(sanitizeBody('card 5555555555554444', 'text/plain', { creditCards: true })).toBe(
      `card ${R}`,
    );
  });
});

describe('contentTypeOf', () => {
  it('returns undefined when there are no headers', () => {
    expect(contentTypeOf(undefined)).toBeUndefined();
  });

  it('finds the Content-Type case-insensitively', () => {
    expect(contentTypeOf({ 'content-type': 'text/html' })).toBe('text/html');
    expect(contentTypeOf({ 'CoNtEnT-tYpE': 'text/html' })).toBe('text/html');
  });

  it('returns undefined when no Content-Type header is present', () => {
    expect(contentTypeOf({ Accept: '*/*' })).toBeUndefined();
  });
});

describe('gateNetworkBody', () => {
  const OPTS = { maxBytes: 1024, captureWithoutType: false };

  it('leaves an event with no body unchanged (identity)', () => {
    const e = evt({ headers: { 'Content-Type': 'application/json' } });
    expect(gateNetworkBody(e, OPTS)).toBe(e);
  });

  it('leaves an event whose body is explicitly null unchanged (identity)', () => {
    const e = evt({ body: null, headers: { 'Content-Type': 'application/json' } });
    expect(gateNetworkBody(e, OPTS)).toBe(e);
  });

  it('preserves a producer-set no_body_reason without re-gating (identity)', () => {
    // Body present but the producer already declared why it is absent — leave it alone.
    const e = evt({ body: 'x'.repeat(99999), no_body_reason: 'cant_read_data' });
    expect(gateNetworkBody(e, OPTS)).toBe(e);
  });

  it('drops a body with a missing Content-Type as no_content_type', () => {
    const out = gateNetworkBody(evt({ body: 'hello' }), OPTS);
    expect(out.custom?.body).toBeNull();
    expect(out.custom?.no_body_reason).toBe('no_content_type');
  });

  it('drops a body with a blank (whitespace) Content-Type as no_content_type', () => {
    const out = gateNetworkBody(evt({ body: 'hi', headers: { 'content-type': '   ' } }), OPTS);
    expect(out.custom?.no_body_reason).toBe('no_content_type');
  });

  it('keeps a Content-Type-less body when captureWithoutType is on', () => {
    const e = evt({ body: 'hello' });
    expect(gateNetworkBody(e, { maxBytes: 1024, captureWithoutType: true })).toBe(e);
  });

  it('drops an over-size body as size_too_large', () => {
    const e = evt({ body: 'x'.repeat(11), headers: { 'Content-Type': 'text/plain' } });
    const out = gateNetworkBody(e, { maxBytes: 10, captureWithoutType: false });
    expect(out.custom?.body).toBeNull();
    expect(out.custom?.no_body_reason).toBe('size_too_large');
  });

  it('keeps a body at exactly the byte limit (identity)', () => {
    const e = evt({ body: 'x'.repeat(10), headers: { 'Content-Type': 'text/plain' } });
    expect(gateNetworkBody(e, { maxBytes: 10, captureWithoutType: false })).toBe(e);
  });

  it('measures size in UTF-8 bytes, not characters', () => {
    // '€' is 3 UTF-8 bytes; one char but over a 2-byte limit.
    const e = evt({ body: '€', headers: { 'Content-Type': 'text/plain' } });
    const out = gateNetworkBody(e, { maxBytes: 2, captureWithoutType: false });
    expect(out.custom?.no_body_reason).toBe('size_too_large');
  });

  it('finds the Content-Type header case-insensitively', () => {
    // Lower-cased header name must still be recognized as a present content type.
    const e = evt({ body: 'x'.repeat(11), headers: { 'CoNtEnT-tYpE': 'text/plain' } });
    const out = gateNetworkBody(e, { maxBytes: 10, captureWithoutType: false });
    // Recognized as present (so not no_content_type) and then dropped on size.
    expect(out.custom?.no_body_reason).toBe('size_too_large');
  });

  it('does not mutate the input event when dropping', () => {
    const e = evt({ body: 'hello' });
    gateNetworkBody(e, OPTS);
    expect(e.custom?.body).toBe('hello');
    expect(e.custom?.no_body_reason).toBeUndefined();
  });

  it('preserves the other custom fields when dropping', () => {
    const e = evt({ body: 'hello', headers: { 'X-A': '1' }, error: 'boom' });
    const out = gateNetworkBody(e, OPTS);
    expect(out.custom?.headers).toEqual({ 'X-A': '1' });
    expect(out.custom?.error).toBe('boom');
  });
});

// `sanitizeBody` applied the key denylist to JSON media types
// ONLY, so the canonical HTML login POST — `new URLSearchParams({username, password})` — was stored in the
// clear. Worse, @bugsee/capture STAMPS the `application/x-www-form-urlencoded` Content-Type when the caller
// set none, which is exactly what lets the body past the capture gate. Android has always redacted these
// (NetworkDataSanitizer.sanitizeBody → redactSensitiveFormBody / redactSensitiveColonLines); this is parity.
const URL_R = '%3Credacted%3E';

describe('sanitizeBody — form-urlencoded key redaction', () => {
  it('redacts the credentials in a form login POST (verbatim)', () => {
    expect(
      sanitizeBody(
        'username=bob&password=hunter2&api_key=K123',
        'application/x-www-form-urlencoded;charset=UTF-8',
      ),
    ).toBe(`username=bob&password=${URL_R}&api_key=${URL_R}`);
  });

  it('redacts a urlencoded-shaped text/plain body (verbatim)', () => {
    expect(sanitizeBody('password=hunter2&ssn=123-45-6789', 'text/plain')).toBe(
      `password=${URL_R}&ssn=${URL_R}`,
    );
  });

  it('redacts when the SDK captured no Content-Type at all', () => {
    expect(sanitizeBody('token=abc', undefined)).toBe(`token=${URL_R}`);
  });

  it('redacts a urlencoded body that arrived under a JSON Content-Type but is not JSON', () => {
    // The JSON parse fails; falling back to the shape pass alone would ship the credential.
    expect(sanitizeBody('password=hunter2', 'application/json')).toBe(`password=${URL_R}`);
  });

  it('leaves a body with no `=` untouched', () => {
    expect(sanitizeBody('just some prose about a password', 'text/plain')).toBe(
      'just some prose about a password',
    );
  });

  it('still applies the shape pass to the surviving values', () => {
    expect(sanitizeBody(`user=bob&note=${GH}`, 'text/plain')).toBe(`user=bob&note=${R}`);
  });

  it('does not redact non-sensitive fields', () => {
    expect(sanitizeBody('page=2&sort=asc', 'application/x-www-form-urlencoded')).toBe(
      'page=2&sort=asc',
    );
  });
});

describe('sanitizeBody — colon-delimited (STOMP / header-style) bodies', () => {
  it('redacts a STOMP CONNECT passcode', () => {
    // WebSocket frame bodies reach the report by default; STOMP puts the credential on a `key:value` line.
    expect(sanitizeBody('CONNECT\naccept-version:1.2\npasscode:s3cret\n', 'text/plain')).toBe(
      `CONNECT\naccept-version:1.2\npasscode:${R}\n`,
    );
  });

  it('leaves a non-sensitive colon line alone, including one whose value contains colons', () => {
    expect(sanitizeBody('started:12:30:01', 'text/plain')).toBe('started:12:30:01');
  });

  it('matches the key ignoring surrounding whitespace', () => {
    expect(sanitizeBody('Authorization: Bearer xyz', 'text/plain')).toBe(`Authorization:${R}`);
  });

  it('matches an INDENTED key — leading whitespace must not hide the credential', () => {
    expect(sanitizeBody('frame\n   passcode: s3cret', 'text/plain')).toBe(
      `frame\n   passcode:${R}`,
    );
  });

  it('does not redact a line that has no colon at all', () => {
    // `indexOf` returns -1 for such a line; slicing on it would read `passwordX` as the key `password`
    // and blank the whole line. Only lines that actually carry `key: value` are eligible.
    expect(sanitizeBody('passwordX\nnote: ok', 'text/plain')).toBe('passwordX\nnote: ok');
  });

  it('leaves a body with no colon untouched', () => {
    expect(sanitizeBody('plain text', 'text/plain')).toBe('plain text');
  });

  it('does not treat a leading colon as a key', () => {
    expect(sanitizeBody(':password', 'text/plain')).toBe(':password');
  });

  it('never corrupts a structured body that it cannot parse', () => {
    // `{"password"` is not a field name, and `<config auth` is not a form key. Reading either as one used to
    // replace the rest of the line/body, leaving unparseable output in the report.
    //
    // The JSON assertion was `toBe(brokenJson)` — asserting the body came back byte-identical, secret and
    // all. That encoded the leak rather than the intent: "does not corrupt" means the STRUCTURE survives,
    // not that the value does. Only the value is replaced now; everything around it is still byte-exact.
    const brokenJson = '{"password": "x", }} not really json';
    expect(sanitizeBody(brokenJson, 'application/json5')).toBe(
      '{"password": "<redacted>", }} not really json',
    );
    expect(sanitizeBody('<config auth="basic" retries="3" host="a.example"/>', 'text/plain')).toBe(
      '<config auth="basic" retries="3" host="a.example"/>',
    );
  });
});

// Review finding (privacy reviewer): the form pass ran on ANY non-JSON body containing `=`, so
// prose whose first `=` was preceded by a denylist substring lost everything after it. Measured across 20
// real repo files as text/plain bodies: 10 lost >90% of their bytes.
describe('sanitizeBody — the form pass never eats a body that is not a form', () => {
  const intact = [
    ['markup', '<config auth="basic" retries="3" host="a.example"/>'],
    ['SQL', 'UPDATE users SET pass_hash = $1 WHERE id = $2 RETURNING id, email'],
    ['html', '<!DOCTYPE html><p>The site is being rebuilt.</p><div class="notice">x</div>'],
    ['css', '.a { padding: 2px; } .pin { display: none; }'],
  ] as const;

  for (const [label, body] of intact) {
    it(`leaves ${label} byte-for-byte`, () => {
      expect(sanitizeBody(body, 'text/plain')).toBe(body);
    });
  }

  it('still redacts a body that IS form-shaped', () => {
    expect(sanitizeBody('username=bob&password=hunter2', 'text/plain')).toBe(
      `username=bob&password=${URL_R}`,
    );
  });

  it('redacts a form body using the legacy `;` separator', () => {
    expect(sanitizeBody('username=bob;password=hunter2', 'text/plain')).toBe(
      `username=bob;password=${URL_R}`,
    );
  });
});

// Findings against the first attempt at this guard. Each case was measured leaking or being
// destroyed before the per-segment rewrite.
describe('sanitizeBody — the form guard decides PER SEGMENT', () => {
  const leaky: Array<[string, string]> = [
    ['UTF-8 key', 'contraseña=x&password=hunter2'],
    ['cyrillic key', 'пароль=x&password=hunter2'],
    ['slash in key', 'a/b=1&password=hunter2'],
    ['question mark in key', 'a?b=1&password=hunter2'],
    ['angle brackets', '<x>=1&password=hunter2'],
    ['unencoded & in a value', 'desc=a & b&password=hunter2'],
    ['unencoded ; and space', 'note=hi; there&password=hunter2'],
    ['quote in key', 'a"b=1&password=hunter2'],
  ];
  for (const [label, body] of leaky) {
    it(`still redacts the password when a neighbouring segment has a ${label}`, () => {
      // A whole-body verdict skipped ALL of these — one odd key shipped a real credential in the clear.
      const out = sanitizeBody(body, 'application/x-www-form-urlencoded');
      expect(out, label).not.toContain('hunter2');
      expect(out, label).toContain(URL_R);
    });
  }

  const intact: Array<[string, string]> = [
    ['markup', '<config auth="basic" retries="3"/>'],
    ['SQL', 'UPDATE users SET pass_hash = $1 WHERE id = $2'],
    ['CSS', '.a { padding: 2px; } .pin { display: none; }'],
    ['a clean .env', 'DB_HOST=db.internal\nDB_PORT=5432\nREGION=us-east-1'],
  ];
  for (const [label, body] of intact) {
    it(`leaves ${label} byte-for-byte`, () => {
      expect(sanitizeBody(body, 'text/plain'), label).toBe(body);
    });
  }

  it('confines a mis-read to ONE line instead of eating the rest of the body', () => {
    // `AUTH_MODE` is form-shaped and matches `auth`, so its value is redacted — over-redaction of a config
    // value, which is the safe direction. What matters is the blast radius: without newline separators the
    // whole file after the first `=` was replaced (63% of bytes gone).
    expect(sanitizeBody('AUTH_MODE=basic\nDB_HOST=db.internal\nDB_PORT=5432', 'text/plain')).toBe(
      `AUTH_MODE=${URL_R}\nDB_HOST=db.internal\nDB_PORT=5432`,
    );
    // …and the same for spaced, comma-separated fields. Keys are trimmed before the shape gate — without
    // that, ` password=hunter2` and `"password"=hunter2` shipped verbatim, because the gate was being
    // applied to the SENSITIVE segment's own key. The cost is that spaced prose is redacted per field.
    expect(sanitizeBody('protein = 12g, carbs = 30g, fat = 5g', 'text/plain')).toBe(
      `protein =${URL_R}, carbs = 30g, fat = 5g`,
    );
    expect(sanitizeBody('protein=12g,carbs=30g,fat=5g', 'text/plain')).toBe(
      `protein=${URL_R},carbs=30g,fat=5g`,
    );
  });
});

describe('sanitizeBody — NDJSON', () => {
  it('redacts every line of a multi-line ndjson body', () => {
    // A previous commit claimed `application/x-ndjson` was covered; real ndjson never parses whole, and the
    // textual passes cannot read JSON, so it shipped byte-for-byte unredacted.
    expect(sanitizeBody('{"password":"x"}\n{"token":"y"}', 'application/x-ndjson')).toBe(
      `{"password":"${R}"}\n{"token":"${R}"}`,
    );
  });

  it('preserves CRLF line endings in an ndjson body', () => {
    // `split('\n')` leaves a trailing `\r` on each line; JSON.parse tolerates it and JSON.stringify drops
    // it, so every `\r` in the body was silently deleted. A byte the SDK invented losing is still a byte
    // the report no longer matches the wire on.
    expect(sanitizeBody('{"password":"x"}\r\n{"a":1}', 'application/x-ndjson')).toBe(
      '{"password":"<redacted>"}\r\n{"a":1}',
    );
  });

  it('preserves blank lines in an ndjson body', () => {
    expect(sanitizeBody('{"token":"y"}\n\n{"password":"x"}', 'application/x-ndjson')).toBe(
      `{"token":"${R}"}\n\n{"password":"${R}"}`,
    );
  });

  it('leaves prose that merely starts with a brace alone', () => {
    const prose = '{not json\nstill not json';
    expect(sanitizeBody(prose, 'text/plain')).toBe(prose);
  });
});

describe('sanitizeBody — the gate is not applied to the sensitive key itself', () => {
  const wrapped = [
    ['leading space', 'foo=1& password=hunter2'],
    ['quoted key', '"password"=hunter2'],
    ['trailing space before =', 'user.password =hunter2'],
    ['tab', 'x&\tpassword=hunter2'],
  ] as const;
  for (const [label, body] of wrapped) {
    it(`redacts a sensitive key wrapped in ${label}`, () => {
      // The neighbour's shape stopped mattering in the per-segment rewrite, but the segment's OWN shape
      // still did — in the leak direction.
      expect(sanitizeBody(body, 'text/plain'), label).not.toContain('hunter2');
    });
  }

  it('still refuses to read prose or markup as a key', () => {
    for (const body of ['<config auth="basic" retries="3"/>', 'my auth token = abc']) {
      expect(sanitizeBody(body, 'text/plain'), body).toBe(body);
    }
  });
});

// A body that cannot be redacted must not go out as it is: it is dropped whole.
describe('sanitizeBody — fails closed', () => {
  const nested = (depth: number): string =>
    `{"a":${'['.repeat(depth)}${']'.repeat(depth)},"password":{"inner":"hunter2"}}`;

  it.each([20_000, 100_000])('drops a document it parses but cannot redact, %i deep', (depth) => {
    expect(sanitizeBody(nested(depth), 'application/json')).toBe(REDACTED);
    expect(sanitizeBody(`{"x":1}\n${nested(depth)}`, 'application/x-ndjson')).toBe(REDACTED);
  });

  it('drops a document whose redacted form cannot be serialized', () => {
    // a getter is not set aside (`withoutPageToJSON`), so the page's function runs, and throws
    Object.defineProperty(Array.prototype, 'toJSON', {
      configurable: true,
      get: () => () => {
        throw new Error('no');
      },
    });
    let out: string[];
    try {
      const line = '{"list":[1],"password":{"inner":"hunter2"}}';
      out = [
        sanitizeBody(line, 'application/json'),
        sanitizeBody(`${line}\n${line}`, 'application/x-ndjson'),
      ];
    } finally {
      delete (Array.prototype as unknown as { toJSON?: unknown }).toJSON;
    }
    expect(out).toEqual([REDACTED, REDACTED]);
  });

  it.each([
    ['an object, cut off', '{"password":{"inner":"hunter2"'],
    ['a list, cut off', '{"password":["hunter2"'],
    ['a string that never ends', '{"password":"hunter2'],
    ['a single-quoted string that never ends', "{'password':'hunter2"],
    ['one that never ends before a later string', '{"password":\'hunter2, "x":"y"}'],
    ['an object beside NaN', '{"password":{"a":"hunter2"},"n":NaN}'],
    ['a list beside NaN', '{"password":["x","hunter2"],"n":NaN}'],
    ['an object, bare key, trailing comma', '{"a":1,password : {"inner":"hunter2"},}'],
    ['after a sensitive key that could be masked', '{"token":"t","password":{"a":"hunter2"},}'],
  ])('drops unparseable JSON holding a sensitive value it cannot mask — %s', (_label, body) => {
    expect(sanitizeBody(body, 'application/json')).toBe(REDACTED);
  });

  it.each([
    ['a container under an ordinary key', '{"city":{"name":"NY"},"list":[1],"n":NaN}'],
    ['an ordinary string that never ends', '{"city":"NY'],
  ])('keeps unparseable JSON with nothing to mask — %s', (_label, body) => {
    expect(sanitizeBody(body, 'application/json')).toBe(body);
  });

  it('masks a closed value in place, whatever follows it', () => {
    expect(sanitizeBody('{"password":"a\\"{[","n":{"x":1},}', 'application/json')).toBe(
      `{"password":"${REDACTED}","n":{"x":1},}`,
    );
  });

  it(
    'stays linear on key-like text that never closes',
    () => {
      expectLinearIn(
        (n) => `{"password":1,${',"\\":'.repeat(n)}`,
        (body) => {
          sanitizeBody(body, 'application/json');
        },
        32_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );

  it.each([
    ['many quotes', (n: number) => `{${'"'.repeat(n)}`],
    ['many apostrophes and colons', (n: number) => `{${"':".repeat(n)}`],
    ['one long word', (n: number) => `{${'a'.repeat(n)}`],
    ['much blank space before keys', (n: number) => `{${' '.repeat(n)}password:1,}`],
  ])(
    'stays linear looking for keys: %s',
    (_what, build) => {
      expectLinearIn(
        build,
        (body) => {
          sanitizeBody(body, 'application/json');
        },
        32_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

// What goes out of a JSON-shaped body that is no JSON document: the whole body only where the text pass cannot be sure of the value.
describe('sanitizeBody — unparseable JSON, very long keys', () => {
  const long = 'x'.repeat(130);
  it.each([
    ['ending in the word', `{"${long}_password":{"a":"p4ss"},"n":NaN}`],
    ['starting with it', `{"password_${long}":["p4ss"],"n":NaN}`],
    ['single-quoted, blanks before the colon', `{'password_${long}' : {"a":"p4ss"},}`],
    ['with an escaped quote inside', `{"password_\\"${long}":{"a":"p4ss"},}`],
    ['bare', `{password_${long}:{"a":"p4ss"},}`],
  ])('does not send the secret: %s', (_case, body) => {
    expect(sanitizeBody(body, 'application/json')).toBe(REDACTED);
  });

  it('leaves a key of 128 characters to the usual reading', () => {
    const key = `password${'x'.repeat(120)}`;
    expect(sanitizeBody(`{"${key}":"p4ss",}`, 'application/json')).toBe(
      `{"${key}":"${REDACTED}",}`,
    );
  });

  it.each([
    `{"${long}":{"a":1},"n":NaN}`,
    `{"password":"p4ss","n":"${long}",}`,
    `{"a":"password ${long}","n":NaN}`,
    `{"password":"p4ss","${long}":1,}`,
    `{"password":"p4ss", ${long}: 1,}`,
    `{"a":"password","b":"${long}",}`,
  ])('still reads a body with other long texts: %s', (body) => {
    const out = sanitizeBody(body, 'application/json');
    expect(out).not.toBe(REDACTED);
    expect(out).toContain(long);
  });
});

describe('sanitizeBody — unparseable JSON, what follows a value', () => {
  it.each([
    '{"password":"p4ss",}',
    '{"password":"p4ss", }',
    '{"password":"p4ss",\n]',
    '{"password":"p4ss", "a" : 1,}',
    "{'password':'p4ss', 'a':1,}",
    '{password:"p4ss", a_$1 :1,}',
  ])('masks the value alone: %s', (body) => {
    expect(sanitizeBody(body, 'application/json')).toBe(body.replace('p4ss', REDACTED));
  });

  it.each([
    '{"password":"p4ss" x}',
    '{"password":"p4ss", x}',
    '{"password":"p4ss", "a" 1}',
    '{"password":"p4ss", : 1}',
    '{"password":"p4ss", "unended:',
    '{"password":"p4ss", "a\\',
  ])('redacts the whole body: %s', (body) => {
    expect(sanitizeBody(body, 'application/json')).toBe(REDACTED);
  });
});

describe('sanitizeBody — unparseable JSON, where a string ends', () => {
  it.each([
    ['an escaped quote', '{"password":"p4\\"ss",}'],
    ['an escaped backslash before the closing quote', '{"password":"p4ss\\\\",}'],
    ['a line break as it is', '{"password":"p4\nss",}'],
    ['an empty one', '{"password":"",}'],
    ['the other quote inside', `{"password":"p4'ss",}`],
    ['an escaped quote in the next key', '{"password":"p4ss","a\\"b":1,}'],
  ])('reads %s', (_case, body) => {
    expect(sanitizeBody(body, 'application/json')).not.toBe(REDACTED);
  });

  it.each([
    ['no closing quote', '{"password":"p4ss'],
    ['only the other quote', `{"password":"p4ss',}`],
    ['the closing quote escaped', '{"password":"p4ss\\",}'],
    ['a lone backslash at the end', '{"password":"p4ss\\'],
    ['an escaped line feed', '{"password":"p4\\\nss",}'],
    ['an escaped carriage return', '{"password":"p4\\\rss",}'],
    ['an escaped line separator', '{"password":"p4\\\u2028ss",}'],
    ['an escaped paragraph separator', '{"password":"p4\\\u2029ss",}'],
    ['a next key that never ends', '{"password":"p4ss","a'],
  ])('gives up on %s', (_case, body) => {
    expect(sanitizeBody(body, 'application/json')).toBe(REDACTED);
  });
});

describe('sanitizeBody — unparseable JSON, linear scans', () => {
  it.each([
    ['quotes and colons', (n: number) => `{${'":'.repeat(n / 2)}`],
    ['long quoted segments', (n: number) => `{"${'x'.repeat(n)}`],
    ['long words', (n: number) => `{${`${'w'.repeat(200)} `.repeat(n / 200)}`],
    ['blanks after a quote', (n: number) => `{"a"${' '.repeat(n)}`],
    ['a long unquoted value', (n: number) => `{,password:${'!'.repeat(n)}`],
    ['escaped quotes after a comma', (n: number) => `{"password":1,"${'\\"'.repeat(n / 2)}`],
    ['escaped quotes in an unended value', (n: number) => `{"password":"${'\\"'.repeat(n / 2)}`],
    ['escaped quotes, single', (n: number) => `{"password":'${"\\'".repeat(n / 2)}`],
  ])(
    'stays linear: %s',
    (_what, build) => {
      expectLinearIn(
        build,
        (body) => {
          sanitizeBody(body, 'application/json');
        },
        32_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

describe('sanitizeBody — unparseable JSON, case by case', () => {
  const R = REDACTED;
  it.each([
    // no sensitive key: the text stays
    ['trailing comma', '{"city":"NY",}', '{"city":"NY",}'],
    ['NaN', '{"n":NaN,"list":[1]}', '{"n":NaN,"list":[1]}'],
    ['cut off inside an ordinary object', '{"a":{"b":"c', '{"a":{"b":"c'],
    // a flat value: only it is lost
    ['string, then NaN', '{"password":"p4ss","n":NaN}', `{"password":"${R}","n":NaN}`],
    ['string, trailing comma', '{"password":"p4ss",}', `{"password":"${R}",}`],
    ['single quotes', "{'password':'p4ss','a':1}", `{'password':'${R}','a':1}`],
    ['number', '{"password":1234,"n":NaN}', `{"password":"${R}","n":NaN}`],
    ['closed string at the cut', '{"a":1,"password":"p4ss"', `{"a":1,"password":"${R}"`],
    ['escaped key', '{"pass\\u0077ord":"p4ss","n":NaN}', `{"pass\\u0077ord":"${R}","n":NaN}`],
    ['escaped key, every letter escaped', '{"\\u0074oken":"p4ss",}', `{"\\u0074oken":"${R}",}`],
    ['key with no value', '{"a":1,"password":', '{"a":1,"password":'],
    // not sure: the whole body
    ['object', '{"password":{"a":"p4ss"},"n":NaN}', R],
    ['list', '{"password":["p4ss"],"n":NaN}', R],
    ['object under an escaped key', '{"pass\\u0077ord":{"a":"p4ss"},}', R],
    ['string cut off', '{"password":"p4ss', R],
    ['string cut off under an escaped key', '{"pass\\u0077ord":"p4ss', R],
    ['text after the value', '{"password":p4ss word,"n":NaN}', R],
    ['two strings', '{"password":"a" "p4ss"}', R],
    ['a bracket inside a bare value', '{"password":a[p4ss],}', R],
    ['an unescaped quote in the value', '{"password":"p4"ss"}', R],
    ['a Python bytes literal', "{'password': b'p4ss'}", R],
    ['a comma inside a broken value', '{"password":"p4","ss","n":1}', R],
    ['a comma inside a call', '{"password":f(1,"p4ss")}', R],
    // a key the pair pass does not see
    ['a missing comma', '{"a":1\n"password":"p4ss"}', R],
    ['a comment before the key', '{"a":1,/*x*/"password":"p4ss"}', R],
    ['a body cut at its start', '"password":"p4ss"}', R],
    ['a bare key with a dash', '{api-key:"p4ss"}', R],
    ['a bare key at the start of a body', 'password:"p4ss"}', R],
    ['a bare key opening a line', '{"a":1\n  password:"p4ss"}', R],
    ['a bare key right after a comment', '{/*x*/password:"p4ss"}', R],
    ['a missing comma on one line', '{"a":1 "password":"p4ss"}', R],
    ['a cut right after the comma', '{"password":"p4ss",', `{"password":"${R}",`],
    ['a single-quoted key next', '{"password":"p4ss", \'b\':1,}', `{"password":"${R}", 'b':1,}`],
    ['a bare key next', '{"password":"p4ss", c:2,}', `{"password":"${R}", c:2,}`],
    ['a bare key after a comment', '{\n// login\npassword:"p4ss"}', R],
    ['a key with other characters, holding an object', '{"user/password":{"a":"p4ss"},}', R],
    // still only the value, or nothing
    ['a comma after the last pair', '{"password":"p4ss" , }', `{"password":"${R}" , }`],
    [
      'a key after the value',
      '{"password":"p4ss", \'b\': 1, c: 2,}',
      `{"password":"${R}", 'b': 1, c: 2,}`,
    ],
    [
      'the word quoted in running text',
      '{"msg":"the \'password\' field","n":NaN}',
      '{"msg":"the \'password\' field","n":NaN}',
    ],
    [
      'the word in an ordinary string',
      '{"msg":"reset password: now","n":NaN}',
      '{"msg":"reset password: now","n":NaN}',
    ],
  ])('%s', (_case, body, out) => {
    expect(sanitizeBody(body, 'application/json')).toBe(out);
  });
});

// JSON carried as text: a string value or a form field that is itself JSON gets the same treatment (#960).
describe('sanitizeBody — JSON carried inside a body', () => {
  const R = REDACTED;
  const secret = { password: 'p4ss' };
  const wrapped = (levels: number): string => {
    let body = JSON.stringify(secret);
    for (let i = 0; i < levels; i += 1) body = JSON.stringify({ body });
    return body;
  };
  const json = (body: string): string => sanitizeBody(body, 'application/json');
  const form = (body: string): string => sanitizeBody(body, 'application/x-www-form-urlencoded');

  it.each([1, 2])('redacts the value precisely %i level(s) down', (levels) => {
    let expected = JSON.stringify({ password: R });
    for (let i = 0; i < levels; i += 1) expected = JSON.stringify({ body: expected });
    expect(json(wrapped(levels))).toBe(expected);
  });

  it.each([3, 4, 5])('masks the text it does not open, %i levels down', (levels) => {
    const expected = JSON.stringify({
      body: JSON.stringify({ body: JSON.stringify({ body: R }) }),
    });
    expect(json(wrapped(levels))).toBe(expected);
  });

  it.each([
    1, 3, 5,
  ])('keeps what holds no sensitive key byte for byte, %i level(s) down', (levels) => {
    let body = '{ "n": 12345678901234567890 , "a": [1.50] }';
    for (let i = 0; i < levels; i += 1) body = JSON.stringify({ body });
    expect(json(body)).toBe(body);
  });

  it.each([
    ['in an array of strings', JSON.stringify({ l: ['x', JSON.stringify(secret)] })],
    ['with blanks in front', JSON.stringify({ b: `  \n\t${JSON.stringify(secret)}` })],
    ['with a byte-order mark in front', JSON.stringify({ b: `\uFEFF${JSON.stringify(secret)}` })],
    ['as the whole body, encoded once', JSON.stringify(JSON.stringify(secret))],
    ['as a list', JSON.stringify({ b: JSON.stringify([secret]) })],
    [
      'as a string encoded once more',
      JSON.stringify({ b: JSON.stringify(JSON.stringify(secret)) }),
    ],
    [
      'unparseable, escaped, under an escaped key',
      JSON.stringify({ b: JSON.stringify('{"pass\\u0077ord":"p4ss",}') }),
    ],
    [
      'unparseable, escaped, with line breaks around the key',
      JSON.stringify({ b: JSON.stringify('{\n"a":1,\npassword\n:"p4ss",}') }),
    ],
    ['unparseable', JSON.stringify({ b: '{"password":"p4ss",}' })],
    ['unparseable, under an escaped key', JSON.stringify({ b: '{"pass\\u0077ord":"p4ss",}' })],
    ['unparseable, a bare key', JSON.stringify({ b: '{password: "p4ss"}' })],
    ['in an unparseable body', `{"b":${JSON.stringify(JSON.stringify(secret))},}`],
    ['under a very long key', JSON.stringify({ b: `{"password_${'x'.repeat(130)}":"p4ss",}` })],
    ['in an unparseable body, escaped twice', `{"b":${JSON.stringify(wrapped(1))},}`],
  ])('does not send the secret %s', (_case, body) => {
    const out = json(body);
    expect(out).not.toContain('p4ss');
    expect(out).toContain('redacted');
  });

  it('reads an escaped line break as one: a bare key on its own line is found', () => {
    const text = '{note here\npassword: "p4ss"}';
    const body = JSON.stringify({ b: JSON.stringify(JSON.stringify(JSON.stringify(text))) });
    expect(json(body)).not.toContain('p4ss');
  });

  it('leaves a form field to the shape pass when only that changes it', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    expect(form(`t=a+b%20 ${jwt}`)).toBe(`t=a+b%20 ${R}`);
  });

  it('masks only the value it cannot read', () => {
    expect(json(JSON.stringify({ a: 1, b: '{"password":"p4ss",}' }))).toBe(
      JSON.stringify({ a: 1, b: R }),
    );
  });

  it('works on every line of NDJSON', () => {
    const line = JSON.stringify({ b: JSON.stringify(secret) });
    const clean = JSON.stringify({ b: JSON.stringify({ password: R }) });
    expect(sanitizeBody(`${line}\n${line}`, 'application/x-ndjson')).toBe(`${clean}\n${clean}`);
  });

  it('does not open the value of a sensitive key', () => {
    expect(json(JSON.stringify({ password: JSON.stringify({ a: 1 }) }))).toBe(
      JSON.stringify({ password: R }),
    );
  });

  it('applies the shape options inside as outside', () => {
    const card = '4111 1111 1111 1111';
    const body = JSON.stringify({ a: card, b: JSON.stringify({ a: card }) });
    for (const options of [undefined, { creditCards: true }]) {
      const out = sanitizeBody(body, 'application/json', options);
      const outside = JSON.parse(out).a as string;
      expect(JSON.parse(JSON.parse(out).b).a).toBe(outside);
    }
  });

  it('leaves ordinary text that only looks like JSON', () => {
    const body = JSON.stringify({ a: '[INFO] started', b: '{not json', c: '"quoted" word' });
    expect(json(body)).toBe(body);
  });

  it.each([
    [
      'encoded',
      `a=1&payload=${encodeURIComponent(JSON.stringify(secret))}&z=2`,
      `a=1&payload=${encodeURIComponent(JSON.stringify({ password: R }))}&z=2`,
    ],
    [
      'with plus for blank',
      `payload=%7B%22password%22%3A+%22p4ss%22%7D`,
      `payload=${encodeURIComponent(JSON.stringify({ password: R }))}`,
    ],
    ['raw', `payload=${JSON.stringify(secret)}`, `payload=${JSON.stringify({ password: R })}`],
    ['nothing sensitive', 'payload=%7B+%22a%22%3A1+%7D&x=%zz', 'payload=%7B+%22a%22%3A1+%7D&x=%zz'],
    [
      'under a sensitive name',
      `password=${encodeURIComponent('{"a":1}')}`,
      'password=%3Credacted%3E',
    ],
    ['raw, cut by an ampersand inside', 'p={"n":"a&b","password":"p4ss"}', `p=${R}`],
    ['a name alone', 'payload&a=1', 'payload&a=1'],
  ])('treats a form field the same: %s', (_case, body, out) => {
    expect(form(body)).toBe(out);
  });

  it('treats a multipart part that has no name the same', () => {
    const body = `--B\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(secret)}\r\n--B--\r\n`;
    expect(sanitizeBody(body, 'multipart/mixed; boundary=B')).toBe(body.replace('p4ss', R));
  });

  it('treats a multipart field the same', () => {
    const body = `--B\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${JSON.stringify(secret)}\r\n--B--\r\n`;
    expect(sanitizeBody(body, 'multipart/form-data; boundary=B')).toBe(body.replace('p4ss', R));
  });

  it.each([
    ['in a carried text', (n: number) => JSON.stringify({ a: `{${'\\'.repeat(n)}` })],
    ['in an unparseable body', (n: number) => `{"a":"${'\\'.repeat(n)}`],
    [
      'many carried texts',
      (n: number) => JSON.stringify(Array.from({ length: n / 16 }, () => '{"a":1,')),
    ],
  ])(
    'stays linear on long runs of backslashes and many texts: %s',
    (_what, build) => {
      expectLinearIn(
        build,
        (body) => {
          json(body);
        },
        32_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );

  it('leaves a body with nothing to redact as it was, whatever text it carries (property)', () => {
    const leaf = fc.oneof(
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.stringMatching(/^[a-z {}[\]":,.\\]{0,20}$/),
    );
    const key = fc.constantFrom('a', 'b', 'items', 'body');
    const { doc } = fc.letrec((tie) => ({
      doc: fc.oneof(
        { depthSize: 'small' },
        leaf,
        fc.array(tie('doc'), { maxLength: 3 }),
        fc.dictionary(key, tie('doc'), { maxKeys: 3 }),
        tie('doc').map((inner) => JSON.stringify(inner)),
        tie('doc').map((inner) => ` ${JSON.stringify(inner, null, 1)}`),
      ),
    }));
    fc.assert(
      fc.property(doc, (value) => {
        const body = JSON.stringify({ value });
        expect(json(body)).toBe(body);
        expect(form(`f=${encodeURIComponent(body)}`)).toBe(`f=${encodeURIComponent(body)}`);
      }),
      { numRuns: 500 },
    );
  });
});

describe('sanitizeBody — carried JSON, linear scans', () => {
  it.each([
    ['separators alone', (n: number) => '&'.repeat(n), 'application/x-www-form-urlencoded'],
    ['cut fields', (n: number) => 'a={"&'.repeat(n / 5), 'application/x-www-form-urlencoded'],
    ['strings', (n: number) => `{"a":[${'"{",'.repeat(n / 4)}NaN]}`, 'application/json'],
    ['unmatched quotes', (n: number) => `{${'\\"'.repeat(n / 2)}`, 'application/json'],
    [
      'escapes that fail',
      (n: number) => `p={${'%zz%'.repeat(n / 4)}`,
      'application/x-www-form-urlencoded',
    ],
    ['blanks', (n: number) => `{"a":"{${' '.repeat(n)}"}`, 'application/json'],
  ])(
    'stays linear: %s',
    (_what, build, type) => {
      expectLinearIn(
        build,
        (body) => {
          sanitizeBody(body, type);
        },
        32_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

describe('sanitizeBody — carried JSON, what a review found', () => {
  it.each([
    'AKIAIOSFODNN7EXAMPLE:password=wJalr',
    'secret_AKIAIOSFODNN7EXAMPLE=wJalrXUtnFEMI',
    'token_sk_live_abc123456789: wJalrXUtnFEMI',
  ])('leaves a part that carries no JSON to the passes after it: %s', (content) => {
    expect(
      sanitizeBody(
        `--B\r\nContent-Disposition: form-data; name="config"\r\n\r\n${content}\r\n--B--\r\n`,
        'multipart/form-data; boundary=B',
      ),
    ).not.toContain('wJalr');
  });

  it.each([
    '[1700000000.123,{"password":"p4ss"}]',
    '[-0.5e+3,{"password":"p4ss"}]',
  ])('opens a list that begins with any number: %s', (text) => {
    expect(sanitizeBody(JSON.stringify({ b: text }), 'application/json')).not.toContain('p4ss');
  });

  it.each([
    '[1] Dune, author: Herbert. A fine book.',
    '[1234] login ok, auth: none, 12ms',
    '{{greeting}} {{name}},\nShipping: {{address}}\n',
  ])('does not take bracketed text for JSON: %s', (text) => {
    const body = JSON.stringify({ m: text });
    expect(sanitizeBody(body, 'application/json')).toBe(body);
  });

  it.each([
    [`a=1&p=${encodeURIComponent("{'author': 'Bob'}")}&q=2&r=3`, `a=1&p=${REDACTED}&q=2&r=3`],
    [
      `p=${encodeURIComponent("{'a': None}")}&q=2&m=${encodeURIComponent('{"author":"Bob"}')}`,
      `p=${encodeURIComponent("{'a': None}")}&q=2&m=${encodeURIComponent(`{"author":"${REDACTED}"}`)}`,
    ],
  ])('masks an encoded value it cannot read alone: %s', (body, out) => {
    expect(sanitizeBody(body, 'application/x-www-form-urlencoded')).toBe(out);
  });

  const R = REDACTED;
  const secret = JSON.stringify({ password: 'p4ss' });
  const json = (body: string): string => sanitizeBody(body, 'application/json');
  const form = (body: string): string => sanitizeBody(body, 'application/x-www-form-urlencoded');
  const part = (content: string): string =>
    `--B\r\nContent-Disposition: form-data; name="f"\r\n\r\n${content}\r\n--B--\r\n`;
  const multipart = (content: string, options?: { creditCards: boolean }): string =>
    sanitizeBody(part(content), 'multipart/form-data; boundary=B', options);

  it.each([
    'password:ab&p4ss',
    'user:bob\npassword: ab&p4ss\nx:1',
  ])('leaves a colon line in a declared form to the colon pass: %j', (body) => {
    expect(form(body)).not.toContain('p4ss');
  });

  it.each([
    ['a duplicate key', '{"n":{"password":"p4ss"},"n":1}'],
    ['a duplicate key under an escape', '{"n":{"\\u0074oken":"p4ss"},"n":1}'],
  ])('does not keep the bytes of %s', (_case, text) => {
    expect(json(JSON.stringify({ b: text }))).not.toContain('p4ss');
    expect(form(`f=${encodeURIComponent(text)}`)).not.toContain('p4ss');
    expect(multipart(text)).not.toContain('p4ss');
  });

  it.each([
    'p={"url":"/x?a=1&b=2","password":"p4ss"}',
    'p={"password":"ab&p4ss"}',
    'p={"a":"&","password":"p4ss"}&q=1',
    'p=%7B%22password%22%3A%22p4ss%zz%22%7D',
    'p=%7B%22password%22:%22p4ss%22,%22rate%22:%225%%22%7D',
    'p=+{"password":"p4ss","r":"5%"}',
    'p=%7B%22password%22%3A%22p4ss%22%2C%22r%22%3A%22%ff%22%7D',
    '%7B%22password%22%3A%22p4ss%22%7D=',
    `${secret}=1`,
    `a=1;payload=${secret}`,
    `a=1\npayload=${secret}`,
    `payload=${JSON.stringify({ password: 'p4ss' }, null, 2)}`,
  ])('does not send the secret of the form %j', (body) => {
    expect(form(body)).not.toContain('p4ss');
  });

  it('keeps the fields before a cut one', () => {
    expect(form('a=1&p={"password":"ab&p4ss"}')).toBe(`a=1&p=${R}`);
  });

  it('keeps what follows unreadable text that names nothing sensitive', () => {
    expect(form('p={"a":1,}&q=2&r={oops:&s=3')).toBe('p={"a":1,}&q=2&r={oops:&s=3');
  });

  it.each([
    'p=%7B%22k%22%3A%22sk%5Flive_abc123def456%22%7D',
    'p={"card":"4111+1111+1111+1111"}',
  ])('sees a shape that the form encoding hides: %s', (body) => {
    const out = sanitizeBody(body, 'application/x-www-form-urlencoded', { creditCards: true });
    expect(out).toContain('redacted');
  });

  it.each([
    ['escaped as \\u0022', '{"b":"{\\u0022password\\u0022:\\u0022p4ss\\u0022}","s":NaN}'],
    ['single-quoted', `{"b":"{'password':'p4ss'}","s":NaN}`],
    ['bare', '{"b":"{password:p4ss}","s":NaN}'],
    ['under a key with an apostrophe', '{"b":"{\\"user\'s password\\":\\"p4ss\\"}","s":NaN}'],
    ['under a long key', `{"b":"{\\"password_${'x'.repeat(130)}\\":\\"p4ss\\"}","s":NaN}`],
    ['after an apostrophe', `{x: don't, "b":"{\\u0022password\\u0022:1,p4ss}","s":NaN}`],
    ['encoded twice', `{"b":"\\u0022{\\u0022password\\u0022:\\u0022p4ss\\u0022}\\u0022","s":NaN}`],
    ['cut off', '{"b":"{\\u0022password\\u0022:\\u0022p4ss'],
  ])('redacts an unreadable body with a carried key %s', (_case, body) => {
    expect(json(body)).not.toContain('p4ss');
  });

  it.each([
    '[GET] /auth/token: 404 in 12ms',
    '[INFO] started, author: Bob',
    '[2024-01-01] GET /shipping: 200',
    '"Dune", author: Herbert',
    '{user} logged in, token: none',
  ])('leaves ordinary text alone: %s', (text) => {
    const body = JSON.stringify({ m: text });
    expect(json(body)).toBe(body);
    expect(multipart(text)).toBe(part(text));
  });

  it.each([
    '[1,{"password":"p4ss",}]',
    '["a",{password:"p4ss"}]',
    '[null,{"password":"p4ss",}]',
  ])('still masks an unreadable list: %s', (text) => {
    expect(json(JSON.stringify({ a: 1, b: text }))).toBe(JSON.stringify({ a: 1, b: R }));
  });

  it('finds a carried key inside single-quoted strings', () => {
    const body = "{'b':'{\\u0022password\\u0022:1,p4ss}','s':NaN}";
    expect(json(body)).toBe(R);
  });

  it('keeps an escape it cannot read where it rewrites a field', () => {
    const out = form('p=%7B%22password%22%3A%22p4ss%22%2C%22r%22%3A%22%ff%22%7D');
    expect(decodeURIComponent(out.slice(2))).toBe(`{"password":"${R}","r":"%ff"}`);
  });

  it.each([
    '%ff',
    '%c0%af',
    '%ed%a0%80',
    '%80',
    '%e2%82',
  ])('reads what is around the bytes it cannot read: %s', (bad) => {
    const out = form(`p=%7B%22r%22%3A%22${bad}%22%2C%22password%22%3A%22p4ss%22%7D`);
    expect(decodeURIComponent(out.slice(2))).toBe(`{"r":"${bad}","password":"${R}"}`);
  });

  it('reads characters of two, three and four bytes', () => {
    const text = JSON.stringify({ a: 'é€😀', password: 'p4ss' });
    const out = form(`p=${encodeURIComponent(text)}`);
    expect(decodeURIComponent(out.slice(2))).toBe(JSON.stringify({ a: 'é€😀', password: R }));
  });

  it('masks a name it cannot read whole, with what follows it', () => {
    expect(form('a=1&{"password":"p4ss",}=1&q=2')).toBe(`a=1&${R}`);
  });

  const deep = `${'['.repeat(20000)}${']'.repeat(20000)}`;

  it('masks only a carried value too deep to walk', () => {
    expect(json(JSON.stringify({ ok: 'keep', b: deep }))).toBe(
      JSON.stringify({ ok: 'keep', b: R }),
    );
  });

  it('never throws on a field too deep to walk', () => {
    expect(form(`p=${deep}`)).toBe(`p=${R}`);
    expect(multipart(deep)).toBe(part(R));
  });

  it('opens a form field and a part two layers deep, and applies the options there', () => {
    const inner = JSON.stringify({ b: JSON.stringify({ password: 'p4ss', n: 1 }) });
    const opened = JSON.stringify({ b: JSON.stringify({ password: R, n: 1 }) });
    expect(form(`f=${inner}`)).toBe(`f=${opened}`);
    expect(multipart(inner)).toBe(part(opened));
    const card = JSON.stringify({ c: '4111 1111 1111 1111' });
    expect(multipart(card, { creditCards: true })).toBe(part(JSON.stringify({ c: R })));
  });

  it('applies the shape pass to carried text it cannot read', () => {
    const body = JSON.stringify({ b: '{"k": "AKIAIOSFODNN7EXAMPLE",}' });
    expect(json(body)).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });
});

// #969: a batch part is a whole HTTP message, or a multipart of its own (an OData change set). Each is read as a body of its own.
describe('sanitizeBody — batch multipart', () => {
  const R = '<redacted>';
  const CR = '\r\n';
  const part = (type: string, content: string): string =>
    ['--B', `Content-Type: ${type}`, 'Content-ID: 1', '', content].join(CR);
  const batch = (...parts: string[]): string => [...parts, '--B--', ''].join(CR);
  const request = (type: string, body: string): string =>
    ['POST /v1/items HTTP/1.1', `Content-Type: ${type}`, '', body].join(CR);
  const mixed = (body: string): string => sanitizeBody(body, 'multipart/mixed; boundary=B');

  it.each([
    [
      'a JSON request',
      'application/json',
      '{"password":"p4ss","a":1}',
      `{"password":"${R}","a":1}`,
    ],
    [
      'a pretty-printed one',
      'application/json; type=entry',
      JSON.stringify({ password: 'p4ss' }, null, 2),
      `{"password":"${R}"}`,
    ],
    ['a nested value', 'application/json', '{"password":{"v":"p4ss"}}', `{"password":"${R}"}`],
    [
      'a form with carried JSON',
      'application/x-www-form-urlencoded',
      'f=%7B%22password%22%3A%22p4ss%22%7D',
      `f=${encodeURIComponent(`{"password":"${R}"}`)}`,
    ],
  ])('redacts the body of %s', (_name, type, body, expected) => {
    const whole = batch(part('application/http', request(type, body)));
    expect(mixed(whole)).toBe(batch(part('application/http', request(type, expected))));
  });

  it('reads a response part, parameters and any case of the header', () => {
    const response = ['HTTP/1.1 200 OK', 'content-type: application/json', '', '{"token":"p4ss"}'];
    const whole = batch(part('Application/HTTP; msgtype=response', response.join(CR)));
    expect(mixed(whole)).toBe(whole.replace('p4ss', R));
  });

  it('reads a message whose lines end in LF alone', () => {
    const inner = 'POST /a HTTP/1.1\nContent-Type: application/json\n\n{"password":{"v":"p4ss"}}';
    const whole = batch(part('application/http', inner));
    expect(mixed(whole)).toBe(whole.replace('{"v":"p4ss"}', `"${R}"`));
  });

  it('reads the parts of a change set inside the batch', () => {
    const set = (body: string): string =>
      [
        '--C',
        'Content-Type: application/http',
        '',
        request('application/json', body),
        '--C--',
        '',
      ].join(CR);
    const whole = batch(part('multipart/mixed; boundary=C', set('{"password":{"v":"p4ss"}}')));
    expect(mixed(whole)).toBe(
      batch(part('multipart/mixed; boundary=C', set(`{"password":"${R}"}`))),
    );
  });

  it('drops what sits deeper than a change set in a batch', () => {
    let inner = request('application/json', '{"a":"p4ss"}');
    let type = 'application/http';
    // one more level than a change set has: a change set inside a change set
    for (const boundary of ['D', 'C']) {
      inner = [`--${boundary}`, `Content-Type: ${type}`, '', inner, `--${boundary}--`, ''].join(CR);
      type = `multipart/mixed; boundary=${boundary}`;
    }
    const out = mixed(batch(part(type, inner)));
    expect(out).not.toContain('p4ss');
    expect(out).toContain(R);
  });

  it.each([
    ['a request with no body', 'GET /a?x=1 HTTP/1.1' + CR + 'Accept: */*' + CR + CR],
    ['a message with no blank line', 'GET /a HTTP/1.1'],
    ['nothing to redact', request('application/json', '{"a":1}')],
    ['text that names a key in passing', request('text/plain', 'the password is on the card')],
  ])('leaves %s as it was', (_name, content) => {
    const whole = batch(part('application/http', content));
    expect(mixed(whole)).toBe(whole);
  });

  // #969 review: a message laid out another way is still read, or dropped where it names a sensitive key and cannot be.
  const nested = '{"password":{"v":"p4ss"}}';
  const post = `POST /a HTTP/1.1${CR}Content-Type: application/json${CR}${CR}${nested}`;
  const masked = `{"password":"${R}"}`;
  it.each([
    [
      'a blank line written LF CRLF',
      `POST /a HTTP/1.1\nContent-Type: application/json\n${CR}${nested}`,
    ],
    ['a blank line with a space on it', `POST /a HTTP/1.1${CR} ${CR}${nested}`],
    ['a blank line with a tab on it', `POST /a HTTP/1.1${CR}\t${CR}${nested}`],
    ['blank lines before the request line', `${CR}${CR}${post}`],
    ['a space before the colon', post.replace('Content-Type:', 'Content-Type :')],
  ])('reads a message with %s, and keeps its layout', (_name, content) => {
    const whole = batch(part('application/http', content));
    expect(mixed(whole)).toBe(whole.replace(nested, masked));
  });

  it.each([
    ['JSON with no request line', '{"password":"p4ss"}'],
    ['a nested value with no request line', nested],
    ['JSON straight after the request line', `POST /a HTTP/1.1${CR}${nested}`],
  ])('leaves no secret in %s', (_name, content) => {
    expect(mixed(batch(part('application/http', content)))).not.toContain('p4ss');
  });

  it('reads folded headers: the part type, the message type and a boundary', () => {
    const set = ['--C', 'Content-Type: application/http', '', post, '--C--', ''].join('\n');
    for (const whole of [
      batch(part(`${CR} application/http`, post)),
      batch(part('application/http', post.replace('Content-Type: ', `Content-Type:${CR}\t`))),
      batch(part(`multipart/mixed;${CR} boundary=C`, set)),
      batch(part('multipart/mixed; boundary = "C"', `${CR}${set}`)),
    ]) {
      const out = mixed(whole);
      expect(out).not.toContain('p4ss');
      expect(out).toContain(`{"password":"${R}"}`);
    }
  });

  // `code=` is a credential only where the body is declared a form: the type has to be read whole, and no further
  const form = 'application/x-www-form-urlencoded';
  it.each([
    ['folded with a space', `Content-Type:${CR} ${form}`],
    ['folded with a tab', `Content-Type:${CR}\t${form}`],
    ['with a parameter on the next line', `Content-Type: ${form};${CR} charset=utf-8`],
    ['with a space before the colon', `Content-Type : ${form}`],
    ['followed by another header', `Content-Type: ${form}${CR}X-Next: a`],
  ])('reads a form type %s', (_name, header) => {
    const content = `POST /a HTTP/1.1${CR}${header}${CR}${CR}code=p4ss`;
    const whole = batch(part('application/http', content));
    expect(mixed(whole)).toBe(whole.replace('p4ss', encodeURIComponent(R)));
  });

  it.each([
    'x',
    'HTTP/1.1 404 Not Found',
    'a b c',
  ])('keeps a first line that is no request line: %s', (line) => {
    const whole = batch(part('application/http', `${line}${CR}${CR}ok`));
    expect(mixed(whole)).toBe(whole);
  });

  it('drops a change set whose boundary is not found, if it names a sensitive key', () => {
    const set = ['--C', 'Content-Type: application/http', '', post, '--C--', ''].join(CR);
    expect(mixed(batch(part('multipart/mixed; boundary=Z', set)))).not.toContain('p4ss');
    const plain = batch(part('multipart/mixed; boundary=Z', 'no parts here'));
    expect(mixed(plain)).toBe(plain);
  });

  it('redacts the address of a request line', () => {
    const whole = batch(
      part('application/http', `GET /v1/x?access_token=p4ss&a=1 HTTP/1.1${CR}${CR}`),
    );
    expect(mixed(whole)).toBe(whole.replace('p4ss', encodeURIComponent(R)));
  });

  it('counts a request inside a request as a level', () => {
    let body = request('application/json', '{"a":"p4ss"}');
    for (const boundary of ['D', 'C']) {
      const inner = [
        `--${boundary}`,
        'Content-Type: application/http',
        '',
        body,
        `--${boundary}--`,
        '',
      ].join(CR);
      body = request(`multipart/mixed; boundary=${boundary}`, inner);
    }
    expect(mixed(batch(part('application/http', body)))).not.toContain('p4ss');
  });

  it('leaves a part of another type to the passes over the whole body', () => {
    const whole = batch(part('text/plain', `POST /a HTTP/1.1${CR}${CR}{"note":{"v":1}}`));
    expect(mixed(whole)).toBe(whole);
  });

  it(
    'takes linear time on many parts and on many header lines',
    () => {
      expectLinearIn(
        (n) =>
          batch(
            ...Array.from({ length: n / 200 }, () =>
              part('application/http', request('application/json', '{"password":"x"}')),
            ),
          ),
        (body) => {
          mixed(body);
        },
        32_000,
      );
      for (const filler of ['\n \t ', '\nContent-Type:\n ']) {
        expectLinearIn(
          (n) =>
            batch(part('application/http', `POST /a HTTP/1.1${filler.repeat(n / filler.length)}x`)),
          (body) => {
            mixed(body);
          },
          32_000,
        );
      }
      expectLinearIn(
        (n) => batch(part('application/http', `POST /a HTTP/1.1${CR}${'x-a: 1\n'.repeat(n / 7)}`)),
        (body) => {
          mixed(body);
        },
        32_000,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

// The message reading runs after every other pass, so it can only mask more: what each of these masked before it stays masked.
describe('sanitizeBody — batch multipart takes nothing away', () => {
  const CR = '\r\n';
  const S = 'p4ss';
  const nested = `{"password":{"v":"${S}"}}`;
  const mx = 'multipart/mixed; boundary=B';
  const fd = 'multipart/form-data; boundary=B';
  const FIELD = 'Content-Disposition: form-data; name="password"';
  const part = (type: string, content: string): string =>
    `--B${CR}Content-Type: ${type}${CR}${CR}${content}${CR}--B--${CR}`;

  it.each([
    ['a part with an empty line between its JSON members', `{"a":1,\n\n"password":"${S}"}`],
    ['a part with an empty line after the brace', `{\n\n"password":"${S}"}`],
    ['an encoded JSON string', JSON.stringify(nested)],
    ['an encoded JSON string before an empty line', JSON.stringify(nested) + CR + CR],
    ['JSON before an empty line', nested + CR + CR],
    ['JSON followed by other text', `{"password":"x"}code=${S}&a=1`],
  ])('keeps masking %s', (_name, content) => {
    for (const type of ['application/http', 'multipart/mixed']) {
      expect(sanitizeBody(part(type, content), mx)).not.toContain(S);
    }
  });

  it.each([
    [
      'a line of spaces before the field headers',
      `--B${CR} ${CR}${FIELD}${CR}${CR}${S}${CR}--B--`,
      fd,
    ],
    [
      'an empty folded line inside the header',
      `--B${CR}Content-Disposition: form-data;${CR} ${CR} name="password"${CR}${CR}${S}${CR}--B--`,
      fd,
    ],
    [
      'an unused boundary with a space before "="',
      `--B${CR}${FIELD}${CR}${CR}${S}${CR}--B--`,
      'multipart/form-data; boundary = Z',
    ],
    [
      'an unused boundary with a space after "="',
      `--B${CR}${FIELD}${CR}${CR}${S}${CR}--B--`,
      'multipart/form-data; boundary= Z',
    ],
  ])('keeps masking a form field behind %s', (_name, body, type) => {
    expect(sanitizeBody(body, type)).not.toContain(S);
  });
});

describe('sanitizeBody — batch messages as clients write them', () => {
  const CR = '\r\n';
  const R = '<redacted>';
  const mx = 'multipart/mixed; boundary=B';
  const open = `--B${CR}Content-Type: application/http${CR}${CR}`;
  const close = `${CR}--B--`;
  const part = (message: string): string => open + message + close;

  it.each([
    ['one empty line after the head', `GET /a?sig=p4ss HTTP/1.1${CR}${CR}`],
    ['headers and one empty line', `GET /a?sig=p4ss HTTP/1.1${CR}Accept: */*${CR}${CR}`],
    ['no empty line', 'GET /a?sig=p4ss HTTP/1.1'],
    ['no version on the request line', `GET /a?key=p4ss${CR}${CR}`],
    [
      'two secrets in the address',
      `GET /a?access_token=p4ss&refresh_token=p4ss HTTP/1.1${CR}Accept: a${CR}${CR}`,
    ],
  ])('sanitizes the address of a request with %s', (_name, message) => {
    const out = sanitizeBody(part(message), mx) as string;
    expect(out).not.toContain('p4ss');
    expect(out.startsWith(open + 'GET /a?')).toBe(true);
    expect(out.endsWith(close)).toBe(true);
  });

  it('keeps the bytes of a JSON body that has nothing secret', () => {
    const body = `{${CR}  "id": 9007199254740993, "n": 1.0${CR}}${CR}`;
    const whole = part(`HTTP/1.1 200 OK${CR}Content-Type: application/json${CR}${CR}${body}`);
    expect(sanitizeBody(whole, mx)).toBe(whole);
  });

  it('keeps a message whose header holds a brace beside a credential header', () => {
    const message = (token: string): string =>
      [
        'HTTP/1.1 200 OK',
        'Report-To: {"group":"a"}',
        `WWW-Authenticate: ${token}`,
        'Content-Type: application/json',
        '',
        '{"name":"ord"}',
      ].join(CR);
    const out = sanitizeBody(part(message('Basic')), mx) as string;
    expect(out).toContain('Report-To: {"group":"a"}');
    expect(out).toContain('{"name":"ord"}');
  });

  it('keeps a head with a brace that names nothing', () => {
    const whole = part(`GET /a HTTP/1.1${CR}{"a":1}`);
    expect(sanitizeBody(whole, mx)).toBe(whole);
  });

  it('finds the parts by the first line when no boundary is declared', () => {
    const whole = part(`GET /a?sig=p4ss HTTP/1.1${CR}${CR}`);
    expect(sanitizeBody(whole, 'multipart/mixed')).toBe(
      whole.replace('p4ss', encodeURIComponent(R)),
    );
  });

  it('keeps bare line feeds around a part', () => {
    const whole =
      '--B\nContent-Type: application/http\n\nPOST /a HTTP/1.1\n\n{"password":"p4ss"}\n--B--\n';
    expect(sanitizeBody(whole, mx)).toBe(whole.replace('p4ss', R));
  });

  it('ends each sniffed part at the delimiter, not at its line break', () => {
    const whole = part(`POST /a HTTP/1.1${CR}${CR}{"password":"p4ss"}`);
    expect(sanitizeBody(whole, 'multipart/mixed')).toBe(whole.replace('p4ss', R));
  });

  it('leaves a part that is JSON to the multipart reading, whatever its type says', () => {
    const whole = part('{\n"password":"p4ss","a":1}');
    expect(sanitizeBody(whole, mx)).toBe(part(`{"password":"${R}","a":1}`));
  });

  it('sanitizes the address of any method', () => {
    const whole = part(`DELETE /a?access_token=p4ss HTTP/1.1${CR}${CR}`);
    expect(sanitizeBody(whole, mx)).not.toContain('p4ss');
  });

  it('does not take the closing delimiter into the last sniffed body', () => {
    const type = 'Content-Type: application/x-www-form-urlencoded';
    const whole = part(`POST /a HTTP/1.1${CR}${type}${CR}${CR}f=%7B%22password%22%3A%22p4ss%22%7D`);
    expect(sanitizeBody(whole, 'multipart/mixed')).toBe(
      whole.replace('p4ss', encodeURIComponent(R)),
    );
  });

  it('masks a list of values straight under the head, with no empty line', () => {
    const whole = part(
      `POST /a HTTP/1.1${CR}Content-Type: application/json${CR}[{"password":"p4ss"}]`,
    );
    expect(sanitizeBody(whole, mx)).not.toContain('p4ss');
  });

  it('splits on delimiter lines only, not on the boundary inside a body', () => {
    const whole = part(`POST /a HTTP/1.1${CR}${CR}{"a":"--B","password":"p4ss"}`);
    expect(sanitizeBody(whole, mx)).toBe(whole.replace('p4ss', R));
  });

  it('reads a part whose delimiter opens the body after no preamble, and one after a preamble', () => {
    const whole = part(`POST /a HTTP/1.1${CR}${CR}{"password":"p4ss"}`);
    for (const body of [whole, `preamble${CR}${whole}`]) {
      expect(sanitizeBody(body, mx)).toBe(body.replace('p4ss', R));
    }
  });
});
