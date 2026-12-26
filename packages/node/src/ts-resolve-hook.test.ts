import { describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs test-support file, no declarations
import { resolve } from '../test-support/ts-resolve-hook.mjs';

type Next = (specifier: string, context: object) => { url: string };
const hook = resolve as (
  specifier: string,
  context: object,
  next: Next,
) => Promise<{ url: string }>;

const notFound = (code = 'ERR_MODULE_NOT_FOUND'): Error => Object.assign(new Error(code), { code });

/** A `nextResolve` that knows only `known` specifiers; anything else throws `code`. */
const resolver = (
  known: string[],
  code?: string,
): { next: Next; asked: string[]; errors: Error[] } => {
  const asked: string[] = [];
  const errors: Error[] = [];
  return {
    asked,
    errors,
    next: (specifier) => {
      asked.push(specifier);
      if (known.includes(specifier)) {
        return { url: `file:///x/${specifier}` };
      }
      const error = notFound(code);
      errors.push(error);
      throw error;
    },
  };
};

describe('ts-resolve-hook (#876: extensionless relative imports under bare strip-types)', () => {
  it('passes a specifier that already resolves straight through', () => {
    const r = resolver(['./a.ts']);
    expect(hook('./a.ts', {}, r.next)).toEqual({ url: 'file:///x/./a.ts' });
    expect(r.asked).toEqual(['./a.ts']);
  });

  it('retries an extensionless relative specifier as `.ts`', () => {
    const r = resolver(['./backoff.ts']);
    expect(hook('./backoff', {}, r.next)).toEqual({ url: 'file:///x/./backoff.ts' });
    expect(r.asked).toEqual(['./backoff', './backoff.ts']);
  });

  it('then as a directory index (`/index.ts`), also when Node reports the directory import', () => {
    const r = resolver(['../spans/index.ts'], 'ERR_UNSUPPORTED_DIR_IMPORT');
    expect(hook('../spans', {}, r.next)).toEqual({ url: 'file:///x/../spans/index.ts' });
    expect(r.asked).toEqual(['../spans', '../spans.ts', '../spans/index.ts']);
  });

  it('rethrows the ORIGINAL error when no shape resolves', () => {
    const r = resolver([]);
    let thrown: unknown;
    try {
      hook('./missing', {}, r.next);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(r.errors[0]); // the FIRST error, not the last retry's
    expect(r.asked).toEqual(['./missing', './missing.ts', './missing/index.ts']);
  });

  it('never rewrites a bare package or a node: builtin specifier', () => {
    for (const specifier of ['@bugsee/nope', 'left-pad', 'node:nope']) {
      const r = resolver([`${specifier}.ts`]);
      expect(() => hook(specifier, {}, r.next)).toThrow(r.errors[0]);
      expect(r.asked).toEqual([specifier]);
    }
  });

  it('rethrows any other error code untouched', () => {
    const r = resolver(['./a.ts'], 'ERR_INVALID_PACKAGE_CONFIG');
    expect(() => hook('./a', {}, r.next)).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_PACKAGE_CONFIG' }),
    );
    expect(r.asked).toEqual(['./a']);
  });
});
