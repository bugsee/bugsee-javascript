import { describe, expect, it } from 'vitest';
import { SESSION_ID_KEY, stampSessionIdOnWire } from './session-id-attribute';
import type { SpanWire, TransactionWire } from './span';

const SESSION = '8f14e45f-ceea-4e67-a9b0-6f2a1b3c4d5e';

const baseWire = (): TransactionWire => ({
  traceId: 't'.repeat(32),
  spanId: 's'.repeat(16),
  name: 'pageload',
  operation: 'pageload',
  status: 'OK',
  sampled: true,
  startTimestampMs: 1,
  endTimestampMs: 2,
  isSnapshot: false,
  spans: [
    {
      spanId: 'c'.repeat(16),
      operation: 'http.client',
      status: 'OK',
      startTimestampMs: 1,
      endTimestampMs: 2,
    },
  ],
});

describe('SESSION_ID_KEY', () => {
  it('is the OTel session.id name Android writes', () => {
    expect(SESSION_ID_KEY).toBe('session.id');
  });
});

describe('stampSessionIdOnWire', () => {
  it('stamps session.id on the root and every child span', () => {
    const wire = baseWire();
    const out = stampSessionIdOnWire(wire, SESSION);
    expect(out.attributes?.['session.id']).toBe(SESSION);
    expect(out.spans[0]?.attributes?.['session.id']).toBe(SESSION);
    expect(wire.attributes).toBeUndefined(); // input untouched
  });

  it('replaces a caller-set session.id on the root and on a child (the key is SDK-owned)', () => {
    const wire = baseWire();
    wire.attributes = { 'session.id': 'caller-root', k: 1 };
    wire.spans = [
      { ...(wire.spans[0] as SpanWire), attributes: { 'session.id': '<redacted>', j: 2 } },
    ];
    const out = stampSessionIdOnWire(wire, SESSION);
    expect(out.attributes).toEqual({ 'session.id': SESSION, k: 1 });
    expect(out.spans[0]?.attributes).toEqual({ 'session.id': SESSION, j: 2 });
    expect(wire.attributes?.['session.id']).toBe('caller-root'); // input untouched
  });

  it('returns the same object when everything already holds this id (idempotent)', () => {
    const once = stampSessionIdOnWire(baseWire(), SESSION);
    expect(stampSessionIdOnWire(once, SESSION)).toBe(once);
  });

  it('re-stamps only the side that differs and keeps the other by identity', () => {
    const base = stampSessionIdOnWire(baseWire(), SESSION);
    const rootStale = { ...base, attributes: { 'session.id': 'old' } };
    const a = stampSessionIdOnWire(rootStale, SESSION);
    expect(a.attributes).toEqual({ 'session.id': SESSION });
    expect(a.spans).toBe(base.spans);
    const spanStale = {
      ...base,
      spans: [{ ...(base.spans[0] as SpanWire), attributes: { 'session.id': 'old' } }],
    };
    const b = stampSessionIdOnWire(spanStale, SESSION);
    expect(b.attributes).toBe(base.attributes);
    expect(b.spans[0]?.attributes?.['session.id']).toBe(SESSION);
  });
});
