import type { AttributeValue } from '@bugsee/types';
import { describe, expect, it } from 'vitest';
import {
  type ContextProvider,
  ContextProviderToken,
  MAX_CONTEXT_ID_LENGTH,
  type RequestContext,
  readContextIds,
  readContextString,
  w3cId,
} from './request-context';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

describe('request-context contracts', () => {
  it('mints a stable ContextProviderToken named "context-provider"', () => {
    expect(ContextProviderToken.name).toBe('context-provider');
  });

  it('models a RequestContext carrying contextId, user, attributes, and the active trace', () => {
    const attributes: Record<string, AttributeValue> = {
      'http.method': 'GET',
      retries: 2,
      sampled: true,
      labels: ['a', 'b'],
    };
    const ctx: RequestContext = {
      contextId: 'ctx-1',
      user: 'alice@example.com',
      attributes,
      trace: { traceId: 't1', spanId: 's1', sampled: true },
    };
    expect(ctx.contextId).toBe('ctx-1');
    expect(ctx.user).toBe('alice@example.com');
    expect(ctx.attributes).toBe(attributes);
    expect(ctx.trace).toEqual({ traceId: 't1', spanId: 's1', sampled: true });
  });

  it('a ContextProvider returns the active RequestContext, or undefined when none is open', () => {
    let current: RequestContext | undefined;
    const provider: ContextProvider = { getCurrent: () => current };

    expect(provider.getCurrent()).toBeUndefined();

    const ctx: RequestContext = { contextId: 'ctx-2' };
    current = ctx;
    expect(provider.getCurrent()).toBe(ctx);
    expect(provider.getCurrent()?.contextId).toBe('ctx-2');
  });
});

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const throwing = (name: string): object =>
  Object.defineProperty({}, name, {
    enumerable: true,
    get() {
      throw new Error(`${name} getter`);
    },
  });

describe('readContextString (round 20: a context field the app broke never breaks the SDK)', () => {
  it('reads a string field as it is, an empty string included', () => {
    expect(readContextString({ user: 'a@b.c' }, 'user')).toBe('a@b.c');
    expect(readContextString({ user: '' }, 'user')).toBe('');
  });

  it('absent: undefined, untold', () => {
    const told: string[] = [];
    expect(readContextString({}, 'user', (t) => told.push(t))).toBeUndefined();
    expect(readContextString(undefined, 'user', (t) => told.push(t))).toBeUndefined();
    expect(readContextString(null, 'user', (t) => told.push(t))).toBeUndefined();
    expect(told).toEqual([]);
  });

  it('a throwing getter or a revoked Proxy: undefined, told as unreadable', () => {
    const told: string[] = [];
    expect(readContextString(throwing('user'), 'user', (t) => told.push(t))).toBeUndefined();
    expect(readContextString(revoked(), 'owner', (t) => told.push(t))).toBeUndefined();
    expect(told).toEqual([
      'Request context user cannot be read: not sent',
      'Request context owner cannot be read: not sent',
    ]);
  });

  it('a value that is not a string: undefined, told as such', () => {
    const told: string[] = [];
    expect(readContextString({ contextId: 7 }, 'contextId', (t) => told.push(t))).toBeUndefined();
    expect(
      readContextString({ user: { toString: () => 'x' } }, 'user', (t) => told.push(t)),
    ).toBeUndefined();
    expect(readContextString({ user: null }, 'user', (t) => told.push(t))).toBeUndefined();
    expect(told).toEqual([
      'Request context contextId is not a string: not sent',
      'Request context user is not a string: not sent',
      'Request context user is not a string: not sent',
    ]);
  });

  it('without a sink it is silent and still never throws', () => {
    expect(readContextString(throwing('user'), 'user')).toBeUndefined();
    expect(readContextString({ user: 1 }, 'user')).toBeUndefined();
  });

  it('reads through the prototype with the context as receiver (a class getter)', () => {
    class Ctx {
      readonly #id = 'private-id';
      get contextId(): string {
        return this.#id;
      }
    }
    expect(readContextString(new Ctx(), 'contextId')).toBe('private-id');
  });
});

describe('readContextIds (the correlation ids, read once, guarded)', () => {
  const trace = { traceId: TRACE, spanId: SPAN, sampled: true };

  it('a well-formed context: its id and trace, as plain values', () => {
    const ids = readContextIds({ contextId: 'c1', trace, attributes: { a: 'b' }, user: 'u' });
    expect(ids).toEqual({
      contextId: 'c1',
      trace: { traceId: TRACE, spanId: SPAN, sampled: true },
    });
    expect(ids?.trace).not.toBe(trace); // a copy: the app editing its trace later changes nothing
  });

  it('no context: undefined, untold', () => {
    const told: string[] = [];
    expect(readContextIds(undefined, (t) => told.push(t))).toBeUndefined();
    expect(readContextIds(null, (t) => told.push(t))).toBeUndefined();
    expect(told).toEqual([]);
  });

  it('a context that is not an object: undefined, told', () => {
    const told: string[] = [];
    expect(readContextIds(42, (t) => told.push(t))).toBeUndefined();
    expect(readContextIds('ctx', (t) => told.push(t))).toBeUndefined();
    expect(told).toEqual([
      'Request context is not an object: not sent',
      'Request context is not an object: not sent',
    ]);
  });

  it('a context id that is not a string is left out; the trace still read', () => {
    const told: string[] = [];
    const ids = readContextIds({ contextId: { id: 1 }, trace }, (t) => told.push(t));
    expect(ids).toEqual({ trace });
    expect(Object.keys(ids ?? {})).toEqual(['trace']); // absent, not `contextId: undefined`
    expect(Object.keys(readContextIds({ contextId: 'c' }) ?? {})).toEqual(['contextId']);
    expect(told).toEqual(['Request context contextId is not a string: not sent']);
  });

  it('a throwing contextId getter is left out, told', () => {
    const told: string[] = [];
    const context = Object.defineProperty({ trace }, 'contextId', {
      get() {
        throw new Error('cid');
      },
    });
    expect(readContextIds(context, (t) => told.push(t))).toEqual({ trace });
    expect(told).toEqual(['Request context contextId cannot be read: not sent']);
  });

  it('a throwing trace getter / a revoked trace is left out, the id kept, told', () => {
    for (const context of [
      Object.defineProperty({ contextId: 'c1' }, 'trace', {
        get() {
          throw new Error('trace getter');
        },
      }),
      { contextId: 'c1', trace: revoked() },
      { contextId: 'c1', trace: throwing('spanId') },
    ]) {
      const told: string[] = [];
      expect(readContextIds(context, (t) => told.push(t))).toEqual({ contextId: 'c1' });
      expect(told).toEqual(['Request context trace cannot be read: not sent']);
    }
  });

  it('a trace that is not an object, or whose ids are not strings, is left out, told', () => {
    for (const bad of [
      'abc',
      7,
      { traceId: 1, spanId: 's' },
      { traceId: 't', spanId: null },
      { spanId: 's' },
    ]) {
      const told: string[] = [];
      expect(readContextIds({ contextId: 'c1', trace: bad }, (t) => told.push(t))).toEqual({
        contextId: 'c1',
      });
      expect(told).toEqual(['Request context trace is not { traceId, spanId } strings: not sent']);
    }
  });

  it('a null trace is no trace, untold', () => {
    const told: string[] = [];
    expect(readContextIds({ contextId: 'c1', trace: null }, (t) => told.push(t))).toEqual({
      contextId: 'c1',
    });
    expect(told).toEqual([]);
  });

  it('a trace with a non-boolean sampled keeps its ids, sampled read as true only when it is true', () => {
    expect(
      readContextIds({ contextId: 'c', trace: { traceId: TRACE, spanId: SPAN, sampled: 'yes' } }),
    ).toEqual({ contextId: 'c', trace: { traceId: TRACE, spanId: SPAN, sampled: false } });
    expect(
      readContextIds({ contextId: 'c', trace: { traceId: TRACE, spanId: SPAN, sampled: false } }),
    ).toEqual({ contextId: 'c', trace: { traceId: TRACE, spanId: SPAN, sampled: false } });
  });

  // Round 21: a trace the application wrote that is not a W3C id pair reached request.json and failed the collector's schema
  // (`^[0-9a-f]{32}$`, never all zeros). The same rule as propagation (`traceparent`): an upper-case id is the same id, lower-cased;
  // anything else is not a trace, left out and told.
  it('lower-cases an upper-case W3C id pair', () => {
    const told: string[] = [];
    expect(
      readContextIds(
        { trace: { traceId: TRACE.toUpperCase(), spanId: SPAN.toUpperCase(), sampled: true } },
        (t) => told.push(t),
      ),
    ).toEqual({ trace: { traceId: TRACE, spanId: SPAN, sampled: true } });
    expect(told).toEqual([]);
  });

  it.each([
    ['a short trace id', { traceId: 'abc', spanId: SPAN }],
    ['a long trace id', { traceId: `${TRACE}0`, spanId: SPAN }],
    ['a short span id', { traceId: TRACE, spanId: SPAN.slice(1) }],
    ['a long span id', { traceId: TRACE, spanId: `${SPAN}0` }],
    ['a non-hex trace id', { traceId: `${TRACE.slice(1)}g`, spanId: SPAN }],
    ['a non-hex span id', { traceId: TRACE, spanId: `${SPAN.slice(1)}-` }],
    ['an all-zero trace id', { traceId: '0'.repeat(32), spanId: SPAN }],
    ['an all-zero span id', { traceId: TRACE, spanId: '0'.repeat(16) }],
    ['a 5 M-character trace id', { traceId: 'a'.repeat(5_000_000), spanId: SPAN }],
  ])('%s is not a trace: left out, the context id kept, told', (_label, bad) => {
    const told: string[] = [];
    expect(readContextIds({ contextId: 'c1', trace: bad }, (t) => told.push(t))).toEqual({
      contextId: 'c1',
    });
    expect(told).toEqual([
      'Request context trace is not a W3C trace (32 and 16 hex digits, not all zero): not sent',
    ]);
  });

  // A function is an object JavaScript can call: its properties read like any object's (a class used as a context, a callable store).
  it('reads a FUNCTION-valued context and a function-valued trace like objects', () => {
    const context = Object.assign(() => undefined, {
      contextId: 'fn-ctx',
      trace: Object.assign(() => undefined, { traceId: TRACE, spanId: SPAN, sampled: true }),
    });
    const told: string[] = [];
    expect(readContextIds(context, (t) => told.push(t))).toEqual({
      contextId: 'fn-ctx',
      trace: { traceId: TRACE, spanId: SPAN, sampled: true },
    });
    expect(told).toEqual([]);
  });

  // Round 21: a 5 M-character contextId reached request.json, and every capture entry it stamped. An id that long is not an id: a cut
  // one would join two distinct contexts that share their first characters, so it is left out (the report and entries carry none), told.
  it(`a contextId longer than ${MAX_CONTEXT_ID_LENGTH} characters is left out, told; one at the bound is kept`, () => {
    const told: string[] = [];
    expect(MAX_CONTEXT_ID_LENGTH).toBe(1024);
    expect(readContextIds({ contextId: 'c'.repeat(MAX_CONTEXT_ID_LENGTH) })).toEqual({
      contextId: 'c'.repeat(MAX_CONTEXT_ID_LENGTH),
    });
    expect(
      readContextIds({ contextId: 'c'.repeat(MAX_CONTEXT_ID_LENGTH + 1), trace }, (t) =>
        told.push(t),
      ),
    ).toEqual({ trace });
    expect(told).toEqual([
      `Request context contextId is longer than ${MAX_CONTEXT_ID_LENGTH} characters: not sent`,
    ]);
  });

  it('a revoked context: nothing readable, every field told, never throws', () => {
    const told: string[] = [];
    expect(readContextIds(revoked(), (t) => told.push(t))).toEqual({});
    expect(told).toEqual([
      'Request context contextId cannot be read: not sent',
      'Request context trace cannot be read: not sent',
    ]);
  });

  it('reads each field ONCE (a getter is never asked twice)', () => {
    let reads = 0;
    const context = Object.defineProperty({ contextId: 'c' }, 'trace', {
      get() {
        reads += 1;
        return { traceId: TRACE, spanId: SPAN, sampled: true };
      },
    });
    expect(readContextIds(context)?.trace?.traceId).toBe(TRACE);
    expect(reads).toBe(1);
  });
});

describe('w3cId (the one W3C trace-context id rule: request.json, propagation, the SSR traceparent)', () => {
  it('keeps a lower-case hex id of the exact length', () => {
    expect(w3cId(TRACE, 32)).toBe(TRACE);
    expect(w3cId(SPAN, 16)).toBe(SPAN);
  });

  it('lower-cases an upper- or mixed-case id', () => {
    expect(w3cId('ABCDEF0123456789ABCDEF0123456789', 32)).toBe('abcdef0123456789abcdef0123456789');
    expect(w3cId('AbCdEf0123456789', 16)).toBe('abcdef0123456789');
  });

  it.each([
    ['not a string', 7, 16],
    ['too short', SPAN.slice(1), 16],
    ['too long', `${SPAN}a`, 16],
    ['a span id where a trace id is asked', SPAN, 32],
    ['not hex', 'g'.repeat(16), 16],
    ['hex with a separator', `${SPAN.slice(0, 15)}-`, 16],
    ['all zeros', '0'.repeat(32), 32],
    ['all zeros (span)', '0'.repeat(16), 16],
    // `'İ'.toLowerCase()` is two units (`i` + a combining dot): never hex, whatever its folded length.
    ['a non-ASCII letter', `${'a'.repeat(15)}İ`, 16],
  ])('refuses an id that is %s', (_label, value, length) => {
    expect(w3cId(value, length as 16 | 32)).toBeUndefined();
  });
});
