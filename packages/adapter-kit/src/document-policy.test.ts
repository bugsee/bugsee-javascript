import { describe, expect, it } from 'vitest';
import {
  applyJsProfilingPolicy,
  applyJsProfilingPolicyToRecord,
  isHtmlContentType,
  mergeDocumentPolicy,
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
