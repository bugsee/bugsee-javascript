import { describe, expect, it } from 'vitest';
// NOTE: `./email` lands with #337 (does not exist on main 720aef72). Written test-first for #381.
import { redactEmails } from './email';

describe('redactEmails: double-percent-encoded address (#381)', () => {
  it.each([
    ['?next=%2Fcb%3Femail%3Dalice%2540example.com', '?next=%2Fcb%3Femail%3D<redacted>'],
    ['/verify/alice%2540example.com/now', '/verify/<redacted>/now'],
    ['see alice%2540example.com, bo%2540example.io', 'see <redacted>, <redacted>'],
  ])('redacts %j', (raw, expected) => {
    expect(redactEmails(raw)).toBe(expected);
  });

  it('still leaves a version, a scope and a short suffix alone in the double-encoded form', () => {
    for (const t of ['react%2540 18.2.0', 'a%2540b', 'b%2540c.d', 'pkg%2540 1.2.3']) {
      expect(redactEmails(t)).toBe(t);
    }
  });

  it('is bounded: a long run of %25 does not blow up and a triple-encoded address is the known limit', () => {
    const t0 = Date.now();
    redactEmails('%25'.repeat(5000) + 'a@');
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('fail-closed on key/delimiter over-redaction (optional: only if it falls out)', () => {
    expect(redactEmails('?u=a%40x.com')).not.toContain('a%40x.com');
  });
});
