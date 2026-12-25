import { describe, expect, it } from 'vitest';
import { EMAIL_ADDRESS, redactEmails, replaceRouteEmails } from './email';
import { defaultClock } from './linear-time.test-helper';
import { REDACTED } from './sensitive';

describe('redactEmails', () => {
  it.each([
    ['Unknown user alice@example.com', 'Unknown user <redacted>'],
    ['bob.smith+tag@corp.co.uk is locked', '<redacted> is locked'],
    ['/verify/alice@example.com/now', '/verify/<redacted>/now'],
    ['/verify/alice%40example.com', '/verify/<redacted>'],
    ['алиса@пример.рф gone', '<redacted> gone'],
    ['ann@example.com, bo@example.io;', '<redacted>, <redacted>;'],
    ['a@b.com,c@d.com;e@f.org', '<redacted>,<redacted>;<redacted>'],
    [
      'to <ann@example.com> and (bo@example.io) "cy@example.net"',
      'to <<redacted>> and (<redacted>) "<redacted>"',
    ],
  ])('redacts every address in %j', (raw, expected) => {
    expect(redactEmails(raw)).toBe(expected);
  });

  it('does not take a version, a scope or a short suffix for an address', () => {
    for (const text of [
      'react@18.2.0 failed',
      'a@b',
      'ends with @',
      'b@c.d',
      '/@handle',
      '/:name@:domain',
    ]) {
      expect(redactEmails(text)).toBe(text);
    }
  });

  it('takes the replacement as given and uses a global pattern that is safe to share', () => {
    expect(redactEmails('x a@example.com y', '%3Credacted%3E')).toBe('x %3Credacted%3E y');
    expect(EMAIL_ADDRESS.flags).toContain('g');
    // `.test` on a global pattern keeps state: a second call must not depend on the first.
    expect(redactEmails('a@example.com')).toBe(redactEmails('a@example.com'));
  });

  it('leaves a URL token to the URL sanitizer: the userinfo marker is not an address, the host stays', () => {
    const url = 'http://alice:%3Credacted%3E@host.example.com/x';
    expect(redactEmails(`failed at ${url} for bob@example.com`)).toBe(
      `failed at ${url} for <redacted>`,
    );
  });

  it.each([
    ['alice@example.com,https://x.example.com', '<redacted>,https://x.example.com'],
    ['contact:alice@example.com;https://h.example.com', 'contact:<redacted>;https://h.example.com'],
    ['user=alice@example.com&next=https://a.example.com', '<redacted>&next=https://a.example.com'],
    ['url:https://x.example.com/,alice@example.com', 'url:https://x.example.com/,<redacted>'],
    ['see https://x.example.com/a?u=bob@example.com', 'see https://x.example.com/a?<redacted>'],
  ])('redacts an address next to, or inside the path or query of, a URL: %j', (raw, expected) => {
    expect(redactEmails(raw)).toBe(expected);
  });

  it.each([
    [
      'ftp://bob@corp.io:%3Credacted%3E@files.corp.io/x',
      'ftp://<redacted>:%3Credacted%3E@files.corp.io/x',
    ],
    [
      'https://alice%40example.com:%3Credacted%3E@host.com/',
      'https://<redacted>:%3Credacted%3E@host.com/',
    ],
  ])('an e-mail address as the user name of a URL whose password was redacted is redacted, the host stays: %j', (raw, expected) => {
    expect(redactEmails(raw)).toBe(expected);
  });

  it('the route pattern takes the whole segment, punctuation included', () => {
    expect(replaceRouteEmails('/u/john(work)@example.com/x', 'R')).toBe('/u/R/x');
  });

  it('is linear on a long run with no address', () => {
    const started = defaultClock();
    redactEmails('a'.repeat(200_000));
    redactEmails('a@'.repeat(50_000));
    redactEmails('a'.repeat(100_000) + '://x');
    redactEmails('a://'.repeat(50_000));
    expect(defaultClock() - started).toBeLessThan(2000); // CPU time in ms
  });

  it('returns REDACTED as the default marker', () => {
    expect(redactEmails('a@example.com')).toBe(REDACTED);
  });
});
