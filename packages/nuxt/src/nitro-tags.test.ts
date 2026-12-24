import { describe, expect, it } from 'vitest';
import { isRecoveredNitroError } from './nitro-tags';

describe('isRecoveredNitroError', () => {
  it.each([
    [{ tags: ['cache'] }, true],
    [{ tags: ['async-data'] }, true],
    [{ tags: ['ssr', 'async-data'] }, true], // surfaced to the app through asyncData.error
    [{ tags: ['request'] }, false],
    [{ tags: ['request', 'response'] }, false],
    [{ tags: ['response'] }, false], // Nitro 3 tags a failing response hook this way
    [{ tags: ['ssr'] }, false],
    [{ tags: ['ssr', 'streaming'] }, false],
    [{ tags: ['ssr', 'error-page'] }, false],
    [{ tags: ['plugin'] }, false],
    [{ tags: ['unhandledRejection'] }, false],
    [{ tags: ['uncaughtException'] }, false],
    [{ tags: [] }, false],
    [{ tags: 'cache' }, false], // not a list
    [{ tags: [1, null] }, false], // not strings
    [{}, false], // Nitro 3's h3 request error has no tags: not provably recovered
    [undefined, false],
    [null, false],
  ])('%j -> %s', (context, expected) => {
    expect(isRecoveredNitroError(context)).toBe(expected);
  });

  it('is false (never throws) for a hostile context or tag list', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(isRecoveredNitroError(revoked.proxy)).toBe(false);
    const hostile = {
      get tags(): never {
        throw new Error('getter');
      },
    };
    expect(isRecoveredNitroError(hostile)).toBe(false);
    const revokedList = Proxy.revocable([], {});
    revokedList.revoke();
    expect(isRecoveredNitroError({ tags: revokedList.proxy })).toBe(false);
  });
});
