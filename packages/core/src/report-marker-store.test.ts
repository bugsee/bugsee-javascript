import { describe, expect, it } from 'vitest';
import { legacyMarkerKey, ReportMarkerStoreToken } from './report-marker-store';
import { generateReportId, isReportId } from './reporting';

describe('ReportMarkerStoreToken', () => {
  it('is a service token named reportMarkerStore', () => {
    expect(ReportMarkerStoreToken.name).toBe('reportMarkerStore');
  });
});

// A marker an older SDK stored under a key no id can take is RE-STORED under this key. Deterministic, so a store that dies between
// writing it and removing the old one writes the SAME entry again on the next launch (never a second copy of the incident); and in a
// namespace `generateReportId` cannot produce (it never writes a `.`), so it never names another incident's marker.
describe('legacyMarkerKey', () => {
  const LEGACY = [
    'order:42',
    'my report',
    '.x',
    '',
    '../escape',
    'a'.repeat(129),
    'a'.repeat(5000),
  ];

  it.each(LEGACY)('is a report id, the same every time (legacy key #%#)', (key) => {
    const fresh = legacyMarkerKey(key);
    expect(isReportId(fresh)).toBe(true);
    expect(legacyMarkerKey(key)).toBe(fresh);
    expect(fresh.startsWith('legacy.')).toBe(true);
  });

  it('differs for different keys, including ones that differ only late or only in length', () => {
    const keys = [
      ...LEGACY,
      'order:43',
      `${'a'.repeat(128)}b`,
      `${'a'.repeat(128)}c`,
      'a'.repeat(130),
    ];
    expect(new Set(keys.map(legacyMarkerKey)).size).toBe(keys.length);
  });

  // PINNED across releases: a launch of a newer SDK must rewrite the entry an older one left half re-stored, not add a second copy.
  // Two 53-bit digests of the key (seeds 0 and 1) and its length, base 36.
  it.each([
    ['order:42', 'legacy.1qdwzeqle5r.qenwcd0snl.8'],
    ['my report', 'legacy.4wov18zc1t.88m67wif5z.9'],
  ])('is stable for %j', (key, expected) => {
    expect(legacyMarkerKey(key)).toBe(expected);
  });

  it('ends with the length of the key, base 36', () => {
    expect(legacyMarkerKey('a'.repeat(129)).split('.')).toHaveLength(4);
    expect(legacyMarkerKey('a'.repeat(129)).endsWith(`.${(129).toString(36)}`)).toBe(true);
    expect(legacyMarkerKey('').endsWith('.0')).toBe(true);
  });

  it('is never a key generateReportId gives', () => {
    for (let i = 0; i < 200; i++) expect(generateReportId()).not.toContain('.');
    expect(legacyMarkerKey('order:42')).toContain('.');
  });
});
