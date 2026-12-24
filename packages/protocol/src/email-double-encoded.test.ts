import { describe, expect, it } from 'vitest';
import { EMAIL_ADDRESS, ROUTE_EMAIL_ADDRESS, redactEmails, replaceRouteEmails } from './email';

describe('double-percent-encoded address (#381)', () => {
  it.each([
    ['?next=%2Fcb%3Femail%3Dalice%2540example.com', '?<redacted>'],
    ['/verify/alice%2540example.com/now', '/verify/<redacted>/now'],
    ['see alice%2540example.com, bo%2540example.io', 'see <redacted>, <redacted>'],
    ['алиса%2540пример.рф', '<redacted>'],
    ['a%2540example.com b%40example.com c@example.com', '<redacted> <redacted> <redacted>'],
  ])('redactEmails redacts %j', (raw, expected) => {
    expect(redactEmails(raw)).toBe(expected);
  });

  it('route rule takes the double-encoded form too', () => {
    expect(replaceRouteEmails('/u/alice%2540example.com/x', 'R')).toBe('/u/R/x');
  });

  it('does not take a version, a scope or a short suffix for an address', () => {
    for (const t of [
      'react%2540 18.2.0',
      'a%2540b',
      'b%2540c.d',
      'pkg%2540 1.2.3',
      '%2540handle',
    ]) {
      expect(redactEmails(t)).toBe(t);
    }
  });

  it.each([
    'a%2541example.com',
    'a%2A40example.com',
    'a%2140example.com',
    'a%2540 example.com',
    'id2540example.com',
    'alice%252540example.com',
    'alice%25%34%30example.com',
    'alice%252Eexample%252Ecom',
  ])('a near miss, or a third level, is not taken for an address: %j', (t) => {
    expect(redactEmails(t)).toBe(t);
    expect([...t.matchAll(EMAIL_ADDRESS)]).toHaveLength(0);
    expect([...t.matchAll(ROUTE_EMAIL_ADDRESS)]).toHaveLength(0);
  });

  it('matches exactly one address in a run of repeated %25 sequences ending in the encoded form', () => {
    const text = `${'%25'.repeat(50)}x%2540example.com`;
    expect([...text.matchAll(EMAIL_ADDRESS)]).toHaveLength(1);
  });

  it('a delimiter-less key before the address is redacted with it (fails closed)', () => {
    expect(redactEmails('?u=a%40x.com')).not.toContain('a%40x.com');
    expect(redactEmails('#user=alice@x.com')).not.toContain('alice');
  });
});
