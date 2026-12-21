import { describe, expect, it, vi } from 'vitest';
import {
  applyJsProfilingPolicy,
  applyJsProfilingPolicyOnWriteHead,
  applyJsProfilingPolicyToRecord,
  applyNitroDocumentPolicy,
  isDocumentStatus,
  isHtmlContentType,
  mergeDocumentPolicy,
  resolveJsProfilingDocumentPolicy,
} from './document-policy';

/** A case-insensitive header bag (this package has no DOM lib, so no global `Headers`). */
class Headers {
  private readonly map = new Map<string, string>();
  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) this.set(k, v);
  }
  get(name: string): string | null {
    return this.map.get(name.toLowerCase()) ?? null;
  }
  set(name: string, value: string): void {
    this.map.set(name.toLowerCase(), value);
  }
  has(name: string): boolean {
    return this.map.has(name.toLowerCase());
  }
}

describe('isDocumentStatus', () => {
  it.each([
    [200],
    [201],
    [206],
    [299],
    [400],
    [404],
    [410],
    [500],
    [503],
    [undefined],
    [null],
    ['200'],
  ])('%j can be a document', (status) => expect(isDocumentStatus(status)).toBe(true));
  it.each([
    [100],
    [101],
    [199],
    [204],
    [205],
    [300],
    [301],
    [302],
    [304],
    [307],
    [399],
  ])('%i cannot', (status) => expect(isDocumentStatus(status)).toBe(false));
});

describe('isHtmlContentType', () => {
  it.each([
    'text/html',
    'text/html; charset=utf-8',
    'TEXT/HTML;charset=UTF-8',
    '  text/html ',
    'application/xhtml+xml',
  ])('accepts %s', (value) => expect(isHtmlContentType(value)).toBe(true));
  it.each([
    'application/json',
    'text/html-sandboxed',
    'text/plain; x=text/html',
    'image/png',
    '',
    undefined,
    null,
    42,
  ])('rejects %s', (value) => expect(isHtmlContentType(value)).toBe(false));
});

describe('mergeDocumentPolicy', () => {
  it('is just the token when nothing is set', () => {
    expect(mergeDocumentPolicy(undefined)).toBe('js-profiling');
    expect(mergeDocumentPolicy(null)).toBe('js-profiling');
    expect(mergeDocumentPolicy('')).toBe('js-profiling');
    expect(mergeDocumentPolicy('   ')).toBe('js-profiling');
    expect(mergeDocumentPolicy([])).toBe('js-profiling');
    expect(mergeDocumentPolicy(7)).toBe('js-profiling');
  });
  it('appends to an existing policy, keeping it first and as written', () => {
    expect(mergeDocumentPolicy('force-load-at-top')).toBe('force-load-at-top, js-profiling');
    expect(mergeDocumentPolicy(' a=?0 , b ')).toBe('a=?0 , b, js-profiling');
  });
  it('joins a list of header lines', () => {
    expect(mergeDocumentPolicy(['a', ' ', 'b'])).toBe('a, b, js-profiling');
    expect(mergeDocumentPolicy(['js-profiling', 'b'])).toBe('js-profiling, b');
  });
  it('leaves a policy that already names js-profiling untouched, including an explicit opt-out', () => {
    expect(mergeDocumentPolicy('js-profiling')).toBe('js-profiling');
    expect(mergeDocumentPolicy('a, JS-Profiling')).toBe('a, JS-Profiling');
    expect(mergeDocumentPolicy('js-profiling=?0')).toBe('js-profiling=?0');
    expect(mergeDocumentPolicy('a, js-profiling;x=1')).toBe('a, js-profiling;x=1');
  });
  it('does not read js-profiling inside a quoted string as a member (RFC 8941 dictionary)', () => {
    expect(mergeDocumentPolicy('report-to="a, js-profiling"')).toBe(
      'report-to="a, js-profiling", js-profiling',
    );
    expect(mergeDocumentPolicy('report-to="x,js-profiling=?0", a')).toBe(
      'report-to="x,js-profiling=?0", a, js-profiling',
    );
    expect(mergeDocumentPolicy('r="a\\", js-profiling"')).toBe(
      'r="a\\", js-profiling", js-profiling',
    );
  });
  it('closes a string after an escaped backslash, and ignores a backslash outside a string', () => {
    expect(mergeDocumentPolicy('r="a\\\\", b')).toBe('r="a\\\\", b, js-profiling');
    // outside a string a backslash escapes nothing: the quote after it opens a string that never closes
    expect(mergeDocumentPolicy('a\\", b="x", c')).toBe('a\\", b="x", c');
  });
  it('still finds a real member after a quoted string that has a comma', () => {
    expect(mergeDocumentPolicy('report-to="a,b", js-profiling')).toBe(
      'report-to="a,b", js-profiling',
    );
    expect(mergeDocumentPolicy('report-to="a,b", js-profiling=?0')).toBe(
      'report-to="a,b", js-profiling=?0',
    );
  });
  it('leaves a value it cannot parse (unterminated quote) untouched instead of mangling it', () => {
    expect(mergeDocumentPolicy('report-to="a, js-profiling')).toBe('report-to="a, js-profiling');
    expect(mergeDocumentPolicy('a, r="x')).toBe('a, r="x');
  });
  it('does not mistake a longer name for the token', () => {
    expect(mergeDocumentPolicy('js-profiling-extra')).toBe('js-profiling-extra, js-profiling');
    expect(mergeDocumentPolicy('x-js-profiling')).toBe('x-js-profiling, js-profiling');
  });
});

describe('applyJsProfilingPolicy', () => {
  it('sets the header on an HTML response', () => {
    const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
    expect(applyJsProfilingPolicy(headers)).toBe(true);
    expect(headers.get('document-policy')).toBe('js-profiling');
  });
  it('appends to an existing Document-Policy', () => {
    const headers = new Headers({ 'content-type': 'text/html', 'Document-Policy': 'a' });
    expect(applyJsProfilingPolicy(headers)).toBe(true);
    expect(headers.get('document-policy')).toBe('a, js-profiling');
  });
  it('does not rewrite a policy that already has js-profiling', () => {
    const set: string[] = [];
    const headers = {
      get: (name: string) => (name === 'content-type' ? 'text/html' : 'js-profiling=?0'),
      set: (name: string) => set.push(name),
    };
    expect(applyJsProfilingPolicy(headers)).toBe(true);
    expect(set).toEqual([]);
  });
  it('leaves non-HTML responses alone', () => {
    const json = new Headers({ 'content-type': 'application/json' });
    expect(applyJsProfilingPolicy(json)).toBe(false);
    expect(json.has('document-policy')).toBe(false);
    const none = new Headers();
    expect(applyJsProfilingPolicy(none)).toBe(false);
    expect(none.has('document-policy')).toBe(false);
  });
  it('tolerates missing or refusing headers', () => {
    expect(applyJsProfilingPolicy(undefined)).toBe(false);
    expect(applyJsProfilingPolicy(null)).toBe(false);
    const refusing = {
      get: () => 'text/html',
      set: () => {
        throw new TypeError('immutable');
      },
    };
    expect(applyJsProfilingPolicy(refusing)).toBe(false);
  });
});

describe('applyJsProfilingPolicyToRecord', () => {
  it('adds the header to an HTML record', () => {
    const record: Record<string, string> = { 'content-type': 'text/html;charset=utf-8' };
    expect(applyJsProfilingPolicyToRecord(record)).toBe(true);
    expect(record['Document-Policy']).toBe('js-profiling');
  });
  it('merges into an existing header whatever its casing, keeping the key', () => {
    const record: Record<string, string | string[]> = {
      'Content-Type': 'text/html',
      'document-policy': ['a', 'b'],
    };
    expect(applyJsProfilingPolicyToRecord(record)).toBe(true);
    expect(record['document-policy']).toBe('a, b, js-profiling');
    expect(Object.keys(record)).toEqual(['Content-Type', 'document-policy']);
  });
  it('reads a list-valued content type', () => {
    const record: Record<string, string | string[]> = { 'content-type': ['text/html'] };
    expect(applyJsProfilingPolicyToRecord(record)).toBe(true);
    expect(record['Document-Policy']).toBe('js-profiling');
  });
  it('leaves non-HTML and missing content types alone', () => {
    const json: Record<string, string> = { 'content-type': 'application/json' };
    expect(applyJsProfilingPolicyToRecord(json)).toBe(false);
    expect(json).toEqual({ 'content-type': 'application/json' });
    const bare: Record<string, string> = {};
    expect(applyJsProfilingPolicyToRecord(bare)).toBe(false);
    expect(bare).toEqual({});
  });
  it('tolerates a hostile record', () => {
    expect(applyJsProfilingPolicyToRecord(undefined)).toBe(false);
    expect(applyJsProfilingPolicyToRecord(null)).toBe(false);
    const frozen = Object.freeze({ 'content-type': 'text/html' });
    expect(applyJsProfilingPolicyToRecord(frozen as never)).toBe(false);
  });
});

describe('applyJsProfilingPolicyToRecord with an already-set policy', () => {
  it('merges the already-set value when the record has none', () => {
    const record: Record<string, string> = { 'content-type': 'text/html' };
    expect(applyJsProfilingPolicyToRecord(record, 'force-load-at-top')).toBe(true);
    expect(record['Document-Policy']).toBe('force-load-at-top, js-profiling');
  });
  it("prefers the record's own value over the already-set one", () => {
    const record: Record<string, string> = { 'content-type': 'text/html', 'document-policy': 'a' };
    applyJsProfilingPolicyToRecord(record, 'b');
    expect(record['document-policy']).toBe('a, js-profiling');
  });
  it('does not add anything to a non-HTML record', () => {
    const record: Record<string, string> = { 'content-type': 'application/json' };
    expect(applyJsProfilingPolicyToRecord(record, 'b')).toBe(false);
    expect(record).toEqual({ 'content-type': 'application/json' });
  });
});

describe('applyNitroDocumentPolicy', () => {
  const html = () => ({ headers: { 'content-type': 'text/html' } as Record<string, string> });
  it('reads a policy set earlier from an h3 v1 event (node.res.getHeader)', () => {
    const response = html();
    const event = {
      node: { res: { getHeader: (n: string) => (n === 'Document-Policy' ? 'a' : undefined) } },
    };
    expect(applyNitroDocumentPolicy(response, { event })).toBe(true);
    expect(response.headers['Document-Policy']).toBe('a, js-profiling');
  });
  it('reads a policy set earlier from an h3 v2 event (res.headers)', () => {
    const response = html();
    const event = { res: { headers: { get: () => 'b' } } };
    applyNitroDocumentPolicy(response, { event });
    expect(response.headers['Document-Policy']).toBe('b, js-profiling');
  });
  it('works without an event, and with an event that throws', () => {
    const plain = html();
    expect(applyNitroDocumentPolicy(plain)).toBe(true);
    expect(plain.headers['Document-Policy']).toBe('js-profiling');
    const hostile = html();
    const event = {
      node: {
        res: {
          getHeader: () => {
            throw new Error('boom');
          },
        },
      },
    };
    expect(applyNitroDocumentPolicy(hostile, { event })).toBe(true);
    expect(hostile.headers['Document-Policy']).toBe('js-profiling');
  });
  it('leaves non-HTML responses and missing responses alone', () => {
    const json = { headers: { 'content-type': 'application/json' } as Record<string, string> };
    expect(
      applyNitroDocumentPolicy(json, { event: { res: { headers: { get: () => 'x' } } } }),
    ).toBe(false);
    expect(json.headers).toEqual({ 'content-type': 'application/json' });
    expect(applyNitroDocumentPolicy(undefined)).toBe(false);
  });
  it('never throws on a hostile response', () => {
    const hostile = {
      get headers(): never {
        throw new Error('boom');
      },
    };
    expect(applyNitroDocumentPolicy(hostile)).toBe(false);
  });
});

describe('resolveJsProfilingDocumentPolicy', () => {
  it('is on only for true, silently', () => {
    const onError = vi.fn();
    expect(resolveJsProfilingDocumentPolicy(true, onError)).toBe(true);
    expect(resolveJsProfilingDocumentPolicy(false, onError)).toBe(false);
    expect(resolveJsProfilingDocumentPolicy(undefined, onError)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });
  it('is OFF for anything else and reports it', () => {
    const onError = vi.fn();
    expect(resolveJsProfilingDocumentPolicy('true', onError)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('got "true"');
    expect(resolveJsProfilingDocumentPolicy(1, undefined)).toBe(false);
  });
});

describe('applyJsProfilingPolicyOnWriteHead', () => {
  /** A minimal ServerResponse: case-insensitive headers, `writeHead` records what would go out. */
  function fakeRes(initial: Record<string, string | string[]> = {}) {
    const headers = new Map<string, unknown>(
      Object.entries(initial).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const sent: { args: unknown[]; policy: unknown }[] = [];
    const res = {
      headersSent: false,
      statusCode: 200,
      getHeader: (n: string) => headers.get(n.toLowerCase()),
      setHeader: (n: string, v: string) => {
        headers.set(n.toLowerCase(), v);
      },
      writeHead(...args: unknown[]) {
        sent.push({ args, policy: headers.get('document-policy') });
        return 'ret';
      },
    };
    return { res, sent, headers };
  }

  it('adds the policy to an HTML response when headers go out', () => {
    const { res, sent } = fakeRes({ 'Content-Type': 'text/html; charset=utf-8' });
    expect(applyJsProfilingPolicyOnWriteHead(res as never)).toBe(true);
    expect(res.writeHead(200)).toBe('ret');
    expect(sent[0]?.policy).toBe('js-profiling');
    expect(sent[0]?.args).toEqual([200]);
  });

  it('does nothing before the headers go out (the type is not known yet)', () => {
    const { res, headers } = fakeRes({ 'content-type': 'text/html' });
    applyJsProfilingPolicyOnWriteHead(res as never);
    expect(headers.has('document-policy')).toBe(false);
  });

  it.each([
    ['application/json'],
    ['text/plain'],
    [undefined],
  ])('leaves a %s response alone', (type) => {
    const { res, sent } = fakeRes(type === undefined ? {} : { 'content-type': type });
    applyJsProfilingPolicyOnWriteHead(res as never);
    res.writeHead(200);
    expect(sent[0]?.policy).toBeUndefined();
  });

  it('appends to a policy set with setHeader, and keeps an existing js-profiling member as written', () => {
    const a = fakeRes({ 'content-type': 'text/html', 'document-policy': 'force-load-at-top' });
    applyJsProfilingPolicyOnWriteHead(a.res as never);
    a.res.writeHead(200);
    expect(a.sent[0]?.policy).toBe('force-load-at-top, js-profiling');
    const b = fakeRes({ 'content-type': 'text/html', 'document-policy': 'js-profiling=?0' });
    applyJsProfilingPolicyOnWriteHead(b.res as never);
    b.res.writeHead(200);
    expect(b.sent[0]?.policy).toBe('js-profiling=?0');
  });

  it('reads the type and policy from the headers passed to writeHead, on a COPY (the caller object is untouched)', () => {
    const { res, sent } = fakeRes();
    applyJsProfilingPolicyOnWriteHead(res as never);
    const given = { 'Content-Type': 'text/html', 'Document-Policy': 'force-load-at-top' };
    res.writeHead(200, 'OK', given);
    expect(sent[0]?.args).toEqual([
      200,
      'OK',
      { 'Content-Type': 'text/html', 'Document-Policy': 'force-load-at-top, js-profiling' },
    ]);
    expect(given['Document-Policy']).toBe('force-load-at-top');
    const bare = { 'content-type': 'text/html' };
    res.writeHead(200, bare);
    expect(sent[1]?.policy).toBe('js-profiling');
  });

  it('the LAST case variant of a header in the writeHead object wins, as in Node', () => {
    const html = fakeRes({ 'x-a': '1' });
    applyJsProfilingPolicyOnWriteHead(html.res as never);
    html.res.writeHead(200, { 'Content-Type': 'application/json', 'content-type': 'text/html' });
    expect(html.sent[0]?.policy).toBe('js-profiling');
    const json = fakeRes();
    applyJsProfilingPolicyOnWriteHead(json.res as never);
    json.res.writeHead(200, { 'content-type': 'text/html', 'Content-Type': 'application/json' });
    expect(json.sent[0]?.policy).toBeUndefined();
    const policy = fakeRes();
    applyJsProfilingPolicyOnWriteHead(policy.res as never);
    policy.res.writeHead(200, {
      'content-type': 'text/html',
      'Document-Policy': 'a',
      'document-policy': 'b',
    });
    expect((policy.sent[0]?.args[1] as Record<string, string>)['document-policy']).toBe(
      'b, js-profiling',
    );
  });

  it('uses a Content-Type set with setHeader when the writeHead headers have none', () => {
    const { res, sent } = fakeRes({ 'content-type': 'text/html' });
    applyJsProfilingPolicyOnWriteHead(res as never);
    res.writeHead(200, { 'x-a': '1' });
    expect(sent[0]?.policy).toBe('js-profiling');
  });

  it('a JSON writeHead header overrides an HTML setHeader type', () => {
    const { res, sent } = fakeRes({ 'content-type': 'text/html' });
    applyJsProfilingPolicyOnWriteHead(res as never);
    res.writeHead(200, { 'content-type': 'application/json' });
    expect(sent[0]?.policy).toBeUndefined();
  });

  it.each([
    [301],
    [302],
    [304],
    [204],
    [205],
  ])('leaves a %i response alone even with an HTML Content-Type', (status) => {
    const explicit = fakeRes({ 'content-type': 'text/html' });
    applyJsProfilingPolicyOnWriteHead(explicit.res as never);
    explicit.res.writeHead(status);
    expect(explicit.sent[0]?.policy).toBeUndefined();
    const implicit = fakeRes({ 'content-type': 'text/html' });
    implicit.res.statusCode = status;
    applyJsProfilingPolicyOnWriteHead(implicit.res as never);
    implicit.res.writeHead(...([] as never[])); // no status argument: the response own statusCode is used
    expect(implicit.sent[0]?.policy).toBeUndefined();
  });

  it('adds it for a 4xx/5xx HTML page, taking the status from the response when none is passed', () => {
    for (const status of [200, 404, 500]) {
      const { res, sent } = fakeRes({ 'content-type': 'text/html' });
      res.statusCode = status;
      applyJsProfilingPolicyOnWriteHead(res as never);
      res.writeHead(...([] as never[]));
      expect(sent[0]?.policy).toBe('js-profiling');
    }
  });

  it('leaves a raw-array headers argument alone', () => {
    const { res, sent } = fakeRes({ 'content-type': 'text/html' });
    applyJsProfilingPolicyOnWriteHead(res as never);
    const raw = ['Content-Type', 'text/html'];
    res.writeHead(200, raw);
    expect(sent[0]?.policy).toBeUndefined();
    expect(sent[0]?.args[1]).toBe(raw);
  });

  it('a list-valued Content-Type uses its first line', () => {
    const { res, sent } = fakeRes({ 'content-type': ['text/html'] });
    applyJsProfilingPolicyOnWriteHead(res as never);
    res.writeHead(200);
    expect(sent[0]?.policy).toBe('js-profiling');
  });

  it('is idempotent per response', () => {
    const { res } = fakeRes({ 'content-type': 'text/html' });
    expect(applyJsProfilingPolicyOnWriteHead(res as never)).toBe(true);
    const wrapped = res.writeHead;
    expect(applyJsProfilingPolicyOnWriteHead(res as never)).toBe(false);
    expect(res.writeHead).toBe(wrapped);
  });

  it('forwards `this` to the original writeHead', () => {
    const { res } = fakeRes({ 'content-type': 'text/html' });
    let seen: unknown;
    res.writeHead = function (this: unknown) {
      seen = this;
      return 0 as never;
    } as never;
    applyJsProfilingPolicyOnWriteHead(res as never);
    res.writeHead();
    expect(seen).toBe(res);
  });

  it('does not touch a response whose headers were already sent', () => {
    const { res, headers } = fakeRes({ 'content-type': 'text/html' });
    res.headersSent = true;
    applyJsProfilingPolicyOnWriteHead(res as never);
    res.writeHead(200);
    expect(headers.has('document-policy')).toBe(false);
  });

  it('still sends the response when reading its headers throws', () => {
    const { res, sent } = fakeRes();
    res.getHeader = () => {
      throw new Error('boom');
    };
    applyJsProfilingPolicyOnWriteHead(res as never);
    expect(res.writeHead(200)).toBe('ret');
    expect(sent).toHaveLength(1);
  });

  it('propagates the framework own writeHead error untouched', () => {
    const { res } = fakeRes({ 'content-type': 'text/html' });
    res.writeHead = () => {
      throw new Error('ERR_HTTP_HEADERS_SENT');
    };
    applyJsProfilingPolicyOnWriteHead(res as never);
    expect(() => res.writeHead(200)).toThrow('ERR_HTTP_HEADERS_SENT');
  });

  it.each([[null], [undefined], [{}], [{ writeHead: 1 }]])('returns false for %j', (value) => {
    expect(applyJsProfilingPolicyOnWriteHead(value as never)).toBe(false);
  });

  it('returns false when the response refuses the wrapper', () => {
    const res = Object.freeze({
      writeHead: () => 0,
      getHeader: () => undefined,
      setHeader: () => 0,
    });
    expect(applyJsProfilingPolicyOnWriteHead(res as never)).toBe(false);
  });
});
