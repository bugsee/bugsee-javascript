import { describe, expect, it } from 'vitest';
import {
  bounded,
  cutAt,
  MAX_TEXT_FIELD_LENGTH,
  messageKey,
  messageText,
  TRUNCATED,
} from './text-bound';

describe('cutAt', () => {
  it('cuts to the given number of UTF-16 units', () => {
    expect(cutAt('abcdef', 3)).toBe('abc');
  });

  it('backs off one unit rather than leave the high half of a surrogate pair', () => {
    expect(cutAt('ab😀', 3)).toBe('ab');
    expect(cutAt('ab😀', 4)).toBe('ab😀');
  });
});

describe('bounded', () => {
  it('keeps a text within the bound as it is', () => {
    expect(bounded('a'.repeat(20), 20)).toBe('a'.repeat(20));
  });

  it('cuts a longer text to the bound, ending in the marker', () => {
    const out = bounded('a'.repeat(21), 20);
    expect(out).toBe(`${'a'.repeat(20 - TRUNCATED.length)}${TRUNCATED}`);
    expect(out).toHaveLength(20);
  });

  it('never leaves half of a surrogate pair at the cut', () => {
    const room = 20 - TRUNCATED.length;
    const out = bounded(`${'a'.repeat(room - 1)}😀${'b'.repeat(20)}`, 20);
    expect(out).toBe(`${'a'.repeat(room - 1)}${TRUNCATED}`);
  });

  // Round 21: the description's scrubber is linear in what it is handed; a 50 MB description was scrubbed whole (36x slower) when
  // the cut came after it. The transform must only ever see what can be kept.
  it('hands the transform at most the room before the marker, never the whole text', () => {
    const seen: number[] = [];
    const out = bounded('x'.repeat(5_000), 100, (kept) => {
      seen.push(kept.length);
      return kept.toUpperCase();
    });
    expect(seen).toEqual([100 - TRUNCATED.length]);
    expect(out).toBe(`${'X'.repeat(100 - TRUNCATED.length)}${TRUNCATED}`);
  });

  it('hands the transform the whole text when it fits, and returns what it made of it', () => {
    const seen: string[] = [];
    expect(
      bounded('abc', 100, (kept) => {
        seen.push(kept);
        return `<${kept}>`;
      }),
    ).toBe('<abc>');
    expect(seen).toEqual(['abc']);
  });

  it('bounds what a transform GREW past the bound', () => {
    const out = bounded('a'.repeat(20), 20, (kept) => `${kept}${kept}`);
    expect(out).toBe(`${'a'.repeat(20 - TRUNCATED.length)}${TRUNCATED}`);
  });

  it('keeps a transform result that grew to exactly the bound', () => {
    expect(bounded('a'.repeat(10), 20, (kept) => `${kept}${kept}`)).toBe('a'.repeat(20));
  });

  it('marks a cut text whose transform shrank it below the room', () => {
    expect(bounded('a'.repeat(30), 20, () => 'short')).toBe(`short${TRUNCATED}`);
  });
});

describe('messageText', () => {
  it('is the message of an Error', () => {
    expect(messageText(new TypeError('boom'))).toBe('boom');
  });

  it('is the message of an error-shaped object', () => {
    expect(messageText({ message: 'shaped' })).toBe('shaped');
  });

  // Round 21: an Error whose `message` getter throws lost the whole report it was being told about.
  it('is the fallback when the message getter throws, and never throws itself', () => {
    const evil = Object.create(Error.prototype, {
      message: {
        get() {
          throw new Error('inner');
        },
      },
    });
    expect(messageText(evil)).toBe('unknown error');
    expect(messageText(evil, 'unreadable')).toBe('unreadable');
  });

  it('is the fallback for a revoked Proxy', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(messageText(proxy)).toBe('unknown error');
  });

  it('is the fallback when the message is not a string or is empty', () => {
    expect(messageText({ message: 42 })).toBe('unknown error');
    expect(messageText(new Error(''))).toBe('unknown error');
    expect(messageText({})).toBe('unknown error');
  });

  it('never stringifies an object (a throwing toString, application data)', () => {
    const hostile = {
      toString() {
        throw new Error('toString');
      },
    };
    expect(messageText(hostile)).toBe('unknown error');
  });

  it('reads a function only for its message, never its source', () => {
    const fn = Object.assign(() => 'secret source', { message: 'fn message' });
    expect(messageText(fn)).toBe('fn message');
    expect(messageText(() => 'secret source')).toBe('unknown error');
  });

  it('is a thrown primitive as text', () => {
    expect(messageText('plain')).toBe('plain');
    expect(messageText(42)).toBe('42');
    expect(messageText(10n)).toBe('10');
    expect(messageText(Symbol('s'))).toBe('Symbol(s)');
    expect(messageText(undefined)).toBe('undefined');
    expect(messageText(null)).toBe('null');
  });

  it('is the fallback for an empty thrown string', () => {
    expect(messageText('')).toBe('unknown error');
  });

  it(`is bounded to ${MAX_TEXT_FIELD_LENGTH} characters, ending in the marker`, () => {
    const out = messageText(new Error('m'.repeat(10_000_000)));
    expect(out).toHaveLength(MAX_TEXT_FIELD_LENGTH);
    expect(out.endsWith(TRUNCATED)).toBe(true);
    expect(messageText('s'.repeat(MAX_TEXT_FIELD_LENGTH))).toBe('s'.repeat(MAX_TEXT_FIELD_LENGTH));
    expect(messageText('s'.repeat(MAX_TEXT_FIELD_LENGTH + 1))).toHaveLength(MAX_TEXT_FIELD_LENGTH);
  });

  it('is the message a class defines as a getter on its prototype (inherited, not own)', () => {
    class Described extends Error {
      override get message(): string {
        return 'from the prototype';
      }
    }
    expect(Object.hasOwn(new Described(), 'message')).toBe(false);
    expect(messageText(new Described())).toBe('from the prototype');
  });
});

// Round 22: the retry's dedupe keyed on messageText, cut at 1,024 characters: two long different messages sharing them were one key.
describe('messageKey', () => {
  it('is the cyrb53 hash of the WHOLE message and its length', () => {
    expect(messageKey('a')).toBe('m1:7929297801672961');
    expect(messageKey('b')).toBe('m1:8684336938537663');
    expect(messageKey('revenge')).toBe('m7:4051478007546757');
    expect(messageKey('revenue')).toBe('m7:8309097637345594');
  });

  it('tells apart two long messages that share their first 1,024 characters (and more)', () => {
    const shared = 'p'.repeat(5000);
    expect(messageKey(new Error(`${shared}A`))).not.toBe(messageKey(new Error(`${shared}B`)));
    expect(messageText(new Error(`${shared}A`))).toBe(messageText(new Error(`${shared}B`)));
  });

  it('is one key for one message, whatever carries it (the same error, two errors, the text itself)', () => {
    const error = new Error('disk full');
    expect(messageKey(error)).toBe(messageKey(error));
    expect(messageKey(new Error('disk full'))).toBe(messageKey(error));
    expect(messageKey('disk full')).toBe(messageKey(error));
    expect(messageKey({ message: 'disk full' })).toBe(messageKey(error));
  });

  it('keys a value with no message string by its identity, and never throws', () => {
    const throwing = new Error('x');
    Object.defineProperty(throwing, 'message', {
      get() {
        throw new Error('getter');
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const plain = {};
    const fn = () => 1;
    const keys = [throwing, revocable.proxy, plain, fn].map((value) => messageKey(value));
    expect(new Set(keys).size).toBe(4);
    expect(keys.every((key) => /^o\d+$/.test(key))).toBe(true);
    expect(messageKey(throwing)).toBe(keys[0]);
    expect(messageKey(plain)).toBe(keys[2]);
    expect(messageKey({})).not.toBe(keys[2]);
  });

  it('keys a thrown primitive by its text', () => {
    expect(messageKey(42)).toBe(messageKey('42'));
    expect(messageKey(undefined)).toBe(messageKey('undefined'));
    expect(messageKey(null)).toBe(messageKey('null'));
  });
});
