import { describe, expect, it } from 'vitest';
import { sanitizeServerText } from './server-text';

describe('sanitizeServerText', () => {
  it('leaves an ordinary reason phrase and an empty one alone', () => {
    expect(sanitizeServerText('Service Unavailable')).toBe('Service Unavailable');
    expect(sanitizeServerText('')).toBe('');
  });

  it('redacts an e-mail address (the shared rule)', () => {
    expect(sanitizeServerText('Unknown user alice@example.com')).toBe('Unknown user <redacted>');
  });

  it('keeps the host of a URL whose credentials were redacted', () => {
    expect(
      sanitizeServerText('failed: http://alice:PWSECRET@api.example.com/x for bob@example.com'),
    ).toBe('failed: http://alice:%3Credacted%3E@api.example.com/x for <redacted>');
  });

  it('still redacts a secret and a URL credential (the message sanitizer runs first)', () => {
    const out = sanitizeServerText(
      'bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig for a@example.com at http://u:pw@h.test/x',
    );
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).not.toContain('a@example.com');
    expect(out).not.toContain(':pw@');
  });
});
