import { describe, expect, it } from 'vitest';
import {
  eventKind,
  plainRejectionValue,
  rejectedAtDescription,
  rejectionLabel,
  rejectionOf,
  unlocatedRejectionLine,
} from './rejection';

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
    expect(rejectionOf(reason)).toEqual({ value: reason, reason });
  });

  it('keeps an ErrorEvent that has an error or a filename for the caller to locate', () => {
    const withError = eventLike('ErrorEvent', { error: new Error('e'), message: 'm' });
    expect(rejectionOf(withError).errorEvent).toBe(withError);
    const withFile = eventLike('ErrorEvent', { error: null, message: 'm', filename: 'a.js' });
    expect(rejectionOf(withFile).errorEvent).toBe(withFile);
  });

  it('describes a BARE ErrorEvent by its message (there is nothing to locate, and it is not cross-origin)', () => {
    const bare = eventLike('ErrorEvent', { error: null, message: 'bare', filename: '' });
    expect(rejectionOf(bare)).toEqual({
      value: { name: 'ErrorEvent', message: 'bare' },
      reason: bare,
    });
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
    expect(rejectionOf(wrapped)).toEqual({ value: 'inner', reason: 'inner' }); // `reason` is what was carried, for classification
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

describe('rejectionLabel', () => {
  it.each([
    ['a string', 'plain', 'rejection.reason:string'],
    ['a number', 404, 'rejection.reason:number'],
    ['undefined', undefined, 'rejection.reason:undefined'],
    ['null', null, 'rejection.reason:null'],
    ['a plain object', { code: 1 }, 'rejection.reason:object'],
    ['a function', () => 1, 'rejection.reason:function'],
    ['a symbol', Symbol('s'), 'rejection.reason:symbol'],
    ['an Event', eventLike('ProgressEvent', {}), 'rejection.reason:event'],
  ])('labels %s structurally', (_name, reason, label) => {
    expect(rejectionLabel(reason)).toBe(label);
  });

  it('has no label for a real Error, any realm, nor an error-like', () => {
    expect(rejectionLabel(new Error('x'))).toBeUndefined();
    expect(
      rejectionLabel({ message: 'm', stack: 'Error: m\n    at f (a.js:1:1)' }),
    ).toBeUndefined();
  });

  it('never throws on a hostile value', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(rejectionLabel(revoked.proxy)).toBe('rejection.reason:object');
  });
});

describe('unlocatedRejectionLine', () => {
  const tail = 'the code that rejected it cannot be named.';
  it.each([
    ['a string', 'x', 'a value of type string (no stack, no source location)'],
    ['null', null, 'a value of type null (no stack, no source location)'],
    ['a plain object', {}, 'a value of type object (no stack, no source location)'],
    ['an Event', eventLike('Event', {}), 'a value of type event (no stack, no source location)'],
    ['an Error', new Error('x'), 'an error that carries no stack or source location'],
  ])('says what %s was', (_name, value, what) => {
    expect(unlocatedRejectionLine(value)).toBe(`Rejected with ${what}: ${tail}`);
  });

  it('never throws on a hostile value', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(unlocatedRejectionLine(revoked.proxy)).toContain('a value of type object');
  });
});

describe('rejectedAtDescription', () => {
  const frame = (trace: string, origin?: 'call') => ({ trace, ...(origin ? { origin } : {}) });
  const crashWith = (frames: Array<{ trace: string; origin?: 'call' }>) =>
    ({ exception: { frames } }) as unknown as Parameters<typeof rejectedAtDescription>[0];

  it('is undefined with no crash, no frames, or no call-site frames', () => {
    expect(rejectedAtDescription(undefined)).toBeUndefined();
    expect(rejectedAtDescription(crashWith([]))).toBeUndefined();
    expect(rejectedAtDescription(crashWith([frame('at marker (<unknown>)')]))).toBeUndefined();
  });

  it('lists only the call-site frames, indented, under "Rejected at:"', () => {
    const text = rejectedAtDescription(
      crashWith([
        frame('at marker (<unknown>)'),
        frame('at a (x.js:1:1)', 'call'),
        frame('at b (y.js:2:2)', 'call'),
      ]),
    );
    expect(text).toBe('Rejected at:\n    at a (x.js:1:1)\n    at b (y.js:2:2)');
  });

  it('caps at 10 frames', () => {
    const many = Array.from({ length: 15 }, (_, i) => frame(`at f${i} (x.js:${i}:1)`, 'call'));
    expect((rejectedAtDescription(crashWith(many)) as string).split('\n')).toHaveLength(11);
  });
});
