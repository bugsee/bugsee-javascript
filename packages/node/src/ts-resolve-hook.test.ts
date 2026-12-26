import { describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs test-support file, no declarations
import { resolve } from '../test-support/ts-resolve-hook.mjs';

type Next = (specifier: string, context: object) => Promise<{ url: string }>;
const hook = resolve as (
  specifier: string,
  context: object,
  next: Next,
) => Promise<{ url: string }>;

const notFound = (code = 'ERR_MODULE_NOT_FOUND'): Error => Object.assign(new Error(code), { code });

/** A `nextResolve` that knows only `known` specifiers; anything else throws `code`. */
const resolver = (known: string[], code?: string): { next: Next; asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    next: async (specifier) => {
      asked.push(specifier);
      if (known.includes(specifier)) {
        return { url: `file:///x/${specifier}` };
      }
      throw notFound(code);
    },
  };
};

describe('ts-resolve-hook (#876: extensionless relative imports under bare strip-types)', () => {
  it('passes a specifier that already resolves straight through', async () => {
    const r = resolver(['./a.ts']);
    expect(await hook('./a.ts', {}, r.next)).toEqual({ url: 'file:///x/./a.ts' });
    expect(r.asked).toEqual(['./a.ts']);
  });

  it('retries an extensionless relative specifier as `.ts`', async () => {
    const r = resolver(['./backoff.ts']);
    expect(await hook('./backoff', {}, r.next)).toEqual({ url: 'file:///x/./backoff.ts' });
    expect(r.asked).toEqual(['./backoff', './backoff.ts']);
  });

  it('then as a directory index (`/index.ts`), also when Node reports the directory import', async () => {
    const r = resolver(['../spans/index.ts'], 'ERR_UNSUPPORTED_DIR_IMPORT');
    expect(await hook('../spans', {}, r.next)).toEqual({ url: 'file:///x/../spans/index.ts' });
    expect(r.asked).toEqual(['../spans', '../spans.ts', '../spans/index.ts']);
  });

  it('rethrows the ORIGINAL error when no shape resolves', async () => {
    const r = resolver([]);
    await expect(hook('./missing', {}, r.next)).rejects.toMatchObject({
      code: 'ERR_MODULE_NOT_FOUND',
    });
    expect(r.asked).toEqual(['./missing', './missing.ts', './missing/index.ts']);
  });

  it('never rewrites a bare package or a node: builtin specifier', async () => {
    for (const specifier of ['@bugsee/nope', 'left-pad', 'node:nope']) {
      const r = resolver([`${specifier}.ts`]);
      await expect(hook(specifier, {}, r.next)).rejects.toMatchObject({
        code: 'ERR_MODULE_NOT_FOUND',
      });
      expect(r.asked).toEqual([specifier]);
    }
  });

  it('rethrows any other error code untouched', async () => {
    const r = resolver(['./a.ts'], 'ERR_INVALID_PACKAGE_CONFIG');
    await expect(hook('./a', {}, r.next)).rejects.toMatchObject({
      code: 'ERR_INVALID_PACKAGE_CONFIG',
    });
    expect(r.asked).toEqual(['./a']);
  });
});
