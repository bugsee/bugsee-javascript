import { describe, expect, it } from 'vitest';
import { isUnrecoveredNitroError } from './nitro-tags';

describe('isUnrecoveredNitroError', () => {
  it.each([
    [{ tags: ['request'] }, true],
    [{ tags: ['plugin', 'request'] }, true],
    [{ tags: ['unhandledRejection'] }, true],
    [{ tags: ['uncaughtException'] }, true],
    [{ tags: ['ssr'] }, true],
    [{ tags: ['ssr', 'streaming'] }, true],
    [{ tags: ['ssr', 'error-page'] }, true],
    [{ tags: ['ssr', 'async-data'] }, false], // surfaced to the app through asyncData.error
    [{ tags: ['async-data'] }, false],
    [{ tags: ['cache'] }, false],
    [{ tags: ['plugin'] }, false],
    [{ tags: [] }, false],
    [{ tags: 'request' }, false], // not a list
    [{ tags: [1, null] }, false], // not strings
    [{}, false],
    [undefined, false],
    [null, false],
  ])('%j -> %s', (context, expected) => {
    expect(isUnrecoveredNitroError(context)).toBe(expected);
  });

  it('is false (never throws) for a hostile context or tag list', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(isUnrecoveredNitroError(revoked.proxy)).toBe(false);
    const hostile = {
      get tags(): never {
        throw new Error('getter');
      },
    };
    expect(isUnrecoveredNitroError(hostile)).toBe(false);
    const revokedList = Proxy.revocable([], {});
    revokedList.revoke();
    expect(isUnrecoveredNitroError({ tags: revokedList.proxy })).toBe(false);
  });
});
