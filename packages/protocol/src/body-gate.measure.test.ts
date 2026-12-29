import { utf8ByteLength } from '@bugsee/util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateNetworkBody } from './sanitize';
import type { NetworkEvent } from './wire';

vi.mock('@bugsee/util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/util')>();
  return { ...actual, utf8ByteLength: vi.fn(actual.utf8ByteLength) };
});

// The gate runs in the page, on every request. A UTF-8 length is never below the string's length, so a body with more characters
// than the limit allows bytes is over it, and reading all of it to say so was the largest cost of a 100 KB request (#1001).
const event = (body: string) =>
  ({
    type: 'before',
    custom: { headers: { 'content-type': 'text/plain' }, body },
  }) as unknown as NetworkEvent;
const gate = (body: string) =>
  gateNetworkBody(event(body), { maxBytes: 8, captureWithoutType: false }).custom;

describe('the size gate measures a body only when its length does not already decide', () => {
  beforeEach(() => {
    vi.mocked(utf8ByteLength).mockClear(); // (a returned mock would be run as the cleanup)
  });

  it('the boundary at the default limit: 20,480 characters of ASCII are kept, one more is dropped, and fewer characters of more bytes are dropped by count', () => {
    const at = (body: string) =>
      gateNetworkBody(event(body), { maxBytes: 20_480, captureWithoutType: false }).custom;
    expect(at('a'.repeat(20_480))?.body).toHaveLength(20_480);
    expect(at('a'.repeat(20_481))).toMatchObject({ body: null, no_body_reason: 'size_too_large' });
    vi.mocked(utf8ByteLength).mockClear();
    expect(at('é'.repeat(10_241))).toMatchObject({ body: null, no_body_reason: 'size_too_large' });
    expect(utf8ByteLength).toHaveBeenCalledOnce(); // 10,241 characters, 20,482 bytes: only counting tells
  });

  it('drops a body longer than the limit without measuring it', () => {
    expect(gate('123456789')).toMatchObject({ body: null, no_body_reason: 'size_too_large' });
    expect(utf8ByteLength).not.toHaveBeenCalled();
  });

  it('measures a body within the limit by length: its bytes may still be over', () => {
    expect(gate('ééééé')).toMatchObject({ body: null, no_body_reason: 'size_too_large' });
    expect(gate('éééé')).toMatchObject({ body: 'éééé' });
    expect(gate('12345678')).toMatchObject({ body: '12345678' });
    expect(utf8ByteLength).toHaveBeenCalledTimes(3);
  });
});
