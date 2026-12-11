import { describe, expect, it } from 'vitest';
import { EMAIL_ADDRESS, ROUTE_EMAIL_ADDRESS, redactEmails } from './email';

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
    expect('/u/alice%2540example.com/x'.replace(ROUTE_EMAIL_ADDRESS, 'R')).toBe('/u/R/x');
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

  it('a triple-encoded address is the documented limit; an adversarial run of %25 yields no match and one pass', () => {
    expect(redactEmails('alice%252540example.com')).toBe('alice%252540example.com');
    for (const n of [1000, 2000, 4000]) {
      const text = `${'%25'.repeat(n)}40x`;
      expect([...text.matchAll(EMAIL_ADDRESS)]).toHaveLength(0);
      expect([...text.matchAll(ROUTE_EMAIL_ADDRESS)]).toHaveLength(0);
    }
  });

  it('a delimiter-less key before the address is redacted with it (fails closed)', () => {
    expect(redactEmails('?u=a%40x.com')).not.toContain('a%40x.com');
    expect(redactEmails('#user=alice@x.com')).not.toContain('alice');
  });
});
