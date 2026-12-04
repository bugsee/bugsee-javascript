import { describe, expect, it } from 'vitest';
import { eventKind, plainRejectionValue, rejectionOf } from './rejection';

const eventLike = (tag: string, fields: Record<string, unknown>) => ({
  [Symbol.toStringTag]: tag,
  ...fields,
});

describe('eventKind', () => {
  it.each([
    ['ErrorEvent', 'ErrorEvent'],
    ['ProgressEvent', 'ProgressEvent'],
    ['Event', 'Event'],
    ['CustomEvent', 'CustomEvent'],
  ])('names a %s by the engine tag', (tag, kind) => {
    expect(eventKind(eventLike(tag, {}))).toBe(kind);
  });

  it.each([
    ['a string', 'Event'],
    ['null', null],
    ['a plain object', {}],
    ['an Error', new Error('x')],
    ['a number', 7],
  ])('is undefined for %s', (_l, value) => {
    expect(eventKind(value)).toBeUndefined();
  });

  it('is undefined for a value whose tag cannot be read', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(eventKind(revoked.proxy)).toBeUndefined();
  });
});

describe('rejectionOf', () => {
  it('passes a non-Event through untouched', () => {
    const reason = { code: 1 };
    expect(rejectionOf(reason)).toEqual({ value: reason });
  });

  it('keeps an ErrorEvent that has an error or a filename for the caller to locate', () => {
    const withError = eventLike('ErrorEvent', { error: new Error('e'), message: 'm' });
    expect(rejectionOf(withError).errorEvent).toBe(withError);
    const withFile = eventLike('ErrorEvent', { error: null, message: 'm', filename: 'a.js' });
    expect(rejectionOf(withFile).errorEvent).toBe(withFile);
  });

  it('describes a BARE ErrorEvent by its message (there is nothing to locate, and it is not cross-origin)', () => {
    const bare = eventLike('ErrorEvent', { error: null, message: 'bare', filename: '' });
    expect(rejectionOf(bare)).toEqual({ value: { name: 'ErrorEvent', message: 'bare' } });
  });

  it('describes other Events by class, type and target tag', () => {
    const progress = eventLike('ProgressEvent', { type: 'error', target: { tagName: 'IMG' } });
    expect(rejectionOf(progress).value).toEqual({
      name: 'ProgressEvent',
      message: 'error on <img>',
    });
  });

  it('unwraps a CustomEvent detail.reason once', () => {
    const wrapped = eventLike('CustomEvent', { detail: { reason: 'inner' } });
    expect(rejectionOf(wrapped)).toEqual({ value: 'inner' });
  });
});

describe('plainRejectionValue (runtimes with no DOM location handling: node, bun, edge)', () => {
  it('returns the thrown error of an ErrorEvent', () => {
    const error = new Error('inside');
    expect(plainRejectionValue(eventLike('ErrorEvent', { error, message: 'm' }))).toBe(error);
  });

  it('describes an ErrorEvent with no error by its message', () => {
    expect(
      plainRejectionValue(eventLike('ErrorEvent', { error: null, message: 'm', filename: 'a.js' })),
    ).toEqual({ name: 'ErrorEvent', message: 'm' });
  });

  it('describes any other Event, and passes everything else through', () => {
    expect(plainRejectionValue(eventLike('Event', { type: 'abort' }))).toEqual({
      name: 'Event',
      message: 'abort',
    });
    expect(plainRejectionValue('plain')).toBe('plain');
  });
});
