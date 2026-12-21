import { describe, expect, it } from 'vitest';
import { addBugseeDocumentPolicy } from './document-policy';

const html = (extra: Record<string, string> = {}) =>
  new Headers({ 'Content-Type': 'text/html; charset=utf-8', ...extra });

describe('addBugseeDocumentPolicy (Remix / React Router entry.server)', () => {
  it('is OFF by default', () => {
    const headers = html();
    expect(addBugseeDocumentPolicy(headers)).toBe(false);
    expect(addBugseeDocumentPolicy(headers, {})).toBe(false);
    expect(headers.has('document-policy')).toBe(false);
  });

  it.each([
    [false],
    ['true'],
    [1],
    [null],
    [''],
  ])('%j stays OFF (only boolean true turns it on)', (value) => {
    const headers = html();
    expect(addBugseeDocumentPolicy(headers, { jsProfilingDocumentPolicy: value as never })).toBe(
      false,
    );
    expect(headers.has('document-policy')).toBe(false);
  });

  it('adds the header to an HTML document', () => {
    const headers = html();
    expect(addBugseeDocumentPolicy(headers, { jsProfilingDocumentPolicy: true })).toBe(true);
    expect(headers.get('document-policy')).toBe('js-profiling');
  });

  it('appends to an existing Document-Policy and keeps an existing js-profiling member', () => {
    const own = html({ 'Document-Policy': 'force-load-at-top' });
    addBugseeDocumentPolicy(own, { jsProfilingDocumentPolicy: true });
    expect(own.get('document-policy')).toBe('force-load-at-top, js-profiling');
    const off = html({ 'Document-Policy': 'js-profiling=?0' });
    addBugseeDocumentPolicy(off, { jsProfilingDocumentPolicy: true });
    expect(off.get('document-policy')).toBe('js-profiling=?0');
  });

  it('leaves a non-HTML response and missing headers alone', () => {
    const json = new Headers({ 'content-type': 'application/json' });
    expect(addBugseeDocumentPolicy(json, { jsProfilingDocumentPolicy: true })).toBe(false);
    expect(json.has('document-policy')).toBe(false);
    expect(addBugseeDocumentPolicy(new Headers(), { jsProfilingDocumentPolicy: true })).toBe(false);
    expect(addBugseeDocumentPolicy(undefined, { jsProfilingDocumentPolicy: true })).toBe(false);
  });

  it('a hostile options argument is no options (OFF) and never throws', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const headers = html();
    expect(addBugseeDocumentPolicy(headers, proxy as never)).toBe(false);
    expect(addBugseeDocumentPolicy(headers, null as never)).toBe(false);
    expect(headers.has('document-policy')).toBe(false);
  });
});
