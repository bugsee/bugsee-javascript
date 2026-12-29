import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isUrlCredentialName,
  SECRET_CODE_WORDS,
  SECRET_COMPOUND,
  SECRET_KEY_WORDS,
} from './sensitive';

// The compound pattern runs only for a name with one of the three endings it can match (#1044: its compile is ~1 ms of a cold
// start). The endings are read off the pattern, so a change to the pattern must show here.

afterEach(() => {
  vi.restoreAllMocks();
});

const PREFIXES = ['', 'x', 'aws', 'amz'];

describe('the compound credential pattern and the endings it is run for', () => {
  it('is the pattern the endings were derived from: anchored, `…key`, `…keyid` or `…code`', () => {
    // A new word GROUP, ending or flag changes this text: derive the gate again before repinning it.
    expect(SECRET_COMPOUND.source).toBe(
      `^(?:x|aws|amz)?(?:(?:${SECRET_KEY_WORDS.join('|')})+key(?:id)?|(?:${SECRET_CODE_WORDS.join('|')})+code)$`,
    );
    expect(SECRET_COMPOUND.flags).toBe('');
  });

  it('every name the word lists and prefixes can build is still recognised', () => {
    const tails = [
      ...SECRET_KEY_WORDS.flatMap((word) => [`${word}key`, `${word}keyid`]),
      ...SECRET_CODE_WORDS.map((word) => `${word}code`),
    ];
    const names = PREFIXES.flatMap((prefix) => tails.map((tail) => prefix + tail));
    expect(names.length).toBeGreaterThan(300);
    expect(names.filter((name) => !isUrlCredentialName(name))).toEqual([]);
    // several words in a row, as the pattern allows
    expect(isUrlCredentialName('shared_access_key')).toBe(true);
    expect(isUrlCredentialName('email_verification_code')).toBe(true);
  });

  it('is not run for a name that ends otherwise', () => {
    const run = vi.spyOn(SECRET_COMPOUND, 'test');
    for (const name of ['i', 'v', 'width', 'keyboard', 'accesskeys', 'codec', 'userid', '']) {
      expect(isUrlCredentialName(name)).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    expect(isUrlCredentialName('zzzcode')).toBe(false); // the right ending, no such word: the pattern decides
    expect(run).toHaveBeenCalledTimes(1);
  });
});
