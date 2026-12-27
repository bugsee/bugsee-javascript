import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Integration (lives here, not in @bugsee/util, because it needs node:vm/fs/child_process): what the aliases do against a REAL host environment — third-party patching, missing polyfills, other realms and an
// actual minifier. These document, by assertion, which situations the aliases are safe in and where their semantics differ from
// the long form (the reference is captured once, when `./intrinsics` is first imported).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const load = async (): Promise<Record<string, (...a: never[]) => unknown>> => {
  vi.resetModules();
  return (await import('@bugsee/util')) as never;
};

describe('intrinsics (integration)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('a patch applied AFTER load (a library wrapping Object.keys) does not reach the alias', async () => {
    const m = await load();
    const original = Object.keys;
    const spy = vi.spyOn(Object, 'keys').mockReturnValue(['patched']);
    try {
      expect(Object.keys({ a: 1 })).toEqual(['patched']);
      expect(m.ObjectKeys!({ a: 1 } as never)).toEqual(['a']);
    } finally {
      spy.mockRestore();
    }
    expect(Object.keys).toBe(original);
  });

  it('a patch applied BEFORE load is what the alias captures (polyfills/instrumentation installed first stay in effect)', async () => {
    const original = Object.keys;
    const patched = vi.fn(original) as unknown as typeof Object.keys;
    Object.keys = patched;
    try {
      const m = await load();
      expect(m.ObjectKeys).toBe(patched);
      expect(m.ObjectKeys!({ a: 1 } as never)).toEqual(['a']);
      expect(patched).toHaveBeenLastCalledWith({ a: 1 });
    } finally {
      Object.keys = original;
    }
  });

  it('one that answers differently from the built-in is not captured (#944)', async () => {
    const original = Object.keys;
    const patched = ((o: object) => [...original(o), 'extra']) as typeof Object.keys;
    Object.keys = patched;
    try {
      const m = await load();
      expect(m.ObjectKeys).not.toBe(patched);
      expect(m.ObjectKeys!({ a: 1 } as never)).toEqual(['a']);
    } finally {
      Object.keys = original;
    }
  });

  it('a polyfill installed AFTER load is NOT seen: a missing static aliases to undefined (the one behavioural hazard)', async () => {
    const original = Object.fromEntries;
    // @ts-expect-error simulating an old runtime without Object.fromEntries
    delete Object.fromEntries;
    try {
      const m = await load();
      expect(m.ObjectFromEntries).toBeUndefined();
      Object.fromEntries = original; // late polyfill
      expect(m.ObjectFromEntries).toBeUndefined();
      // Loading is still safe (no throw at import): other aliases are intact.
      expect(m.ObjectKeys).toBe(Object.keys);
    } finally {
      Object.fromEntries = original;
    }
  });

  it('ObjectHasOwn is the one alias with a fallback: it is a working function on an engine without Object.hasOwn (WebKit before 15.4)', async () => {
    const original = Object.hasOwn;
    // @ts-expect-error simulating an engine without Object.hasOwn
    delete Object.hasOwn;
    try {
      const m = await load();
      expect(m.ObjectHasOwn?.({ a: 1 } as never, 'a' as never)).toBe(true);
      expect(m.ObjectHasOwn?.({ a: 1 } as never, 'toString' as never)).toBe(false);
    } finally {
      Object.hasOwn = original;
    }
  });

  it('a missing Reflect makes import-time capture throw nothing only if Reflect exists (documented: SDK targets ES2015+)', async () => {
    expect(typeof Reflect).toBe('object');
    const m = await load();
    expect(m.ReflectApply).toBe(Reflect.apply);
  });

  it('ArrayIsArray recognises arrays from another realm (where `instanceof Array` would fail)', async () => {
    const m = await load();
    const foreign = vm.runInNewContext('[1, 2, 3]') as unknown[];
    expect(foreign instanceof Array).toBe(false);
    expect(m.ArrayIsArray!(foreign as never)).toBe(true);
    expect(m.ArrayIsArray!(vm.runInNewContext('({length: 1})') as never)).toBe(false);
  });

  it('ObjectKeys/JSONStringify work on objects and strings from another realm', async () => {
    const m = await load();
    const foreign = vm.runInNewContext('({ a: 1, b: [2] })') as object;
    expect(m.ObjectKeys!(foreign as never)).toEqual(['a', 'b']);
    expect(m.JSONStringify!(foreign as never)).toBe('{"a":1,"b":[2]}');
  });

  it('aliases survive being passed as callbacks and destructured (no `this` is ever needed)', async () => {
    const m = await load();
    const { ObjectKeys, MathMax, NumberIsFinite, ReflectOwnKeys } = m as unknown as Record<
      string,
      (...a: unknown[]) => unknown
    >;
    expect([{ a: 1 }, { b: 1, c: 2 }].map((o) => ObjectKeys!(o))).toEqual([['a'], ['b', 'c']]);
    expect([1, Infinity, NaN, 2].filter((n) => NumberIsFinite!(n))).toEqual([1, 2]);
    expect(MathMax!(...[3, 9, 4])).toBe(9);
    expect(ReflectOwnKeys!({ x: 1 })).toEqual(['x']);
  });

  it('Proxy traps still fire through the aliases (ownKeys/get/has are observable)', async () => {
    const m = await load();
    const seen: string[] = [];
    const proxy = new Proxy(
      { a: 1 },
      {
        ownKeys: (t) => (seen.push('ownKeys'), Reflect.ownKeys(t)),
        getOwnPropertyDescriptor: (t, k) => (
          seen.push('gopd'), Reflect.getOwnPropertyDescriptor(t, k)
        ),
        has: (t, k) => (seen.push('has'), Reflect.has(t, k)),
        get: (t, k, r) => (seen.push('get'), Reflect.get(t, k, r)),
      },
    );
    expect(m.ObjectKeys!(proxy as never)).toEqual(['a']);
    expect(m.ReflectHas!(proxy as never, 'a' as never)).toBe(true);
    expect(m.ReflectGet!(proxy as never, 'a' as never)).toBe(1);
    expect(seen).toEqual(['ownKeys', 'gopd', 'has', 'get']);
  });

  it('frozen / hostile inputs behave as with the long form (throw vs. false)', async () => {
    const m = await load();
    const frozen = Object.freeze({ a: 1 });
    expect(() =>
      m.ObjectDefineProperty!(frozen as never, 'b' as never, { value: 1 } as never),
    ).toThrow(TypeError);
    expect(m.ReflectDefineProperty!(frozen as never, 'b' as never, { value: 1 } as never)).toBe(
      false,
    );
    expect(m.ReflectSet!(frozen as never, 'a' as never, 2 as never)).toBe(false);
    expect(() => m.ObjectKeys!(null as never)).toThrow(TypeError);
  });

  describe('through a real minifier (esbuild --bundle --minify)', () => {
    const esbuild = createRequire(import.meta.url).resolve('esbuild/bin/esbuild');
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    const bundle = (entry: string, minify: boolean): string => {
      const dir = mkdtempSync(join(tmpdir(), 'intrinsics-'));
      dirs.push(dir);
      const entryFile = join(dir, 'entry.ts');
      const outFile = join(dir, 'out.js');
      writeFileSync(
        entryFile,
        entry.replaceAll(
          'INTRINSICS',
          JSON.stringify(join(ROOT, 'packages/util/src/intrinsics.ts')),
        ),
      );
      execFileSync(esbuild, [
        entryFile,
        '--bundle',
        '--format=iife',
        '--log-level=error',
        `--outfile=${outFile}`,
        ...(minify ? ['--minify'] : []),
      ]);
      return readFileSync(outFile, 'utf8');
    };

    const ENTRY = `
      import { ObjectKeys, ArrayIsArray, MathMax, JSONStringify, ObjectGetOwnPropertySymbols } from INTRINSICS;
      const out = [ObjectKeys({ a: 1, b: 2 }), ArrayIsArray([]), MathMax(1, 5, 3), JSONStringify({ x: 1 }), ObjectGetOwnPropertySymbols({})];
      (globalThis as any).__result = out;
    `;

    it('the minified bundle runs and yields the same result as the unminified one', () => {
      const run = (code: string) => {
        const ctx: Record<string, unknown> = {};
        vm.runInNewContext(code, Object.assign(ctx, { globalThis: ctx }));
        return JSON.stringify(ctx.__result);
      };
      expect(run(bundle(ENTRY, true))).toBe(run(bundle(ENTRY, false)));
      expect(run(bundle(ENTRY, true))).toBe('[["a","b"],true,5,"{\\"x\\":1}",[]]');
    });

    it('long-form `Object.keys(...)` call sites survive minification, aliased ones do not (the whole point)', () => {
      // Many call sites: the alias file has a fixed cost (esbuild keeps a few unused declarations such as `Object.hasOwn`, because
      // it cannot prove a global property read is pure), which only pays off once the same intrinsic is used repeatedly — as in the SDK.
      const sites = 120; // the fixed cost grows a little with every alias file member (the pinned prototype methods are kept too)
      const calls = (name: string): string =>
        Array.from({ length: sites }, () => `${name}(o)`).join(', ');
      const long = bundle(
        `const o = { a: 1 }; (globalThis as any).__r = [${calls('Object.keys')}];`,
        true,
      );
      expect(long.match(/Object\.keys/g)?.length).toBe(sites);
      const aliased = bundle(
        `import { ObjectKeys } from INTRINSICS; const o = { a: 1 }; (globalThis as any).__r = [${calls('ObjectKeys')}];`,
        true,
      );
      // the declaration only, however many call sites: once handed to the load-time check, once as the value kept
      expect(aliased.match(/Object\.keys/g)?.length).toBe(2);
      expect(aliased).not.toContain('ObjectKeys'); // the identifier itself was mangled
      expect(aliased.length).toBeLessThan(long.length);
    });
  });
});
