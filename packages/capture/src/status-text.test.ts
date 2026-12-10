import { describe, expect, it } from 'vitest';
import { sanitizeStatusText } from './status-text';

describe('sanitizeStatusText', () => {
  it('leaves an ordinary reason phrase and an empty one alone', () => {
    expect(sanitizeStatusText('Service Unavailable')).toBe('Service Unavailable');
    expect(sanitizeStatusText('')).toBe('');
  });

  it.each([
    ['Unknown user alice@example.com', 'Unknown user <redacted>'],
    ['bob.smith+tag@corp.co.uk is locked', '<redacted> is locked'],
    ['no account for (eve@mail.example.org).', 'no account for (<redacted>).'],
    ['to: "ann@example.com", bo@example.io;', 'to: "<redacted>", <redacted>;'],
    ['алиса@пример.рф gone', '<redacted> gone'],
  ])('redacts an e-mail address in %j', (raw, expected) => {
    expect(sanitizeStatusText(raw)).toBe(expected);
  });

  it('does not take a version, a scope or a short suffix for an address', () => {
    for (const text of ['react@18.2.0 failed', 'a@b', 'ends with @', 'b@c.d']) {
      expect(sanitizeStatusText(text)).toBe(text);
    }
  });

  it('still redacts a secret (the shared message sanitizer runs first)', () => {
    const out = sanitizeStatusText(
      'bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig for a@example.com',
    );
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).not.toContain('a@example.com');
  });

  it('is linear on a long run with no address', () => {
    const started = Date.now();
    sanitizeStatusText('a'.repeat(200_000));
    sanitizeStatusText('a@'.repeat(50_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
