// Probes taken LATER (#922: the injected WebView scripts defer them): the first crash built may come after the source was switched
// off, and its wrapper frames must still be the SDK's. A file of its own: the registry of marked frames is process-wide.
import { buildCrashJson, type CrashJson, deferSdkProbes, parseV8Stack } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createFetchInterceptor } from './fetch-interceptor';

type Fn = (...args: unknown[]) => unknown;

const firstUserMember = (error: unknown): string | undefined =>
  (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception.frames.find(
    (frame) => frame.user,
  )?.data?.member;

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

describe('a probe taken after its source was switched off', () => {
  it('fetch: a captured call that failed while it was on still names the caller', () => {
    let current: Fn | undefined = JSON.parse as unknown as Fn; // a native that throws: no frame of its own
    const target = {
      get: () => current,
      set: (value: Fn | undefined) => {
        current = value;
      },
    };
    let error: unknown;
    deferSdkProbes();
    try {
      const off = createFetchInterceptor({ target: target as never }).onAny(() => {});
      function appFetches(): unknown {
        return (target.get() as Fn)('{');
      }
      error = thrownBy(appFetches);
      off();
    } finally {
      deferSdkProbes(false);
    }
    expect(firstUserMember(error)).toBe('appFetches');
  });
});
