// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Guards the CLASS of bug behind the 0.1.0-beta.6 Angular break: a `//# sourceMappingURL=` comment at column
// 0 that is not the file's last line is deleted by Angular's esbuild builder, which (when it was the tail of
// the inlined worker template literal) took the closing backtick with it. The checker is
// scripts/check-dist-sourcemaps.mjs (also run in CI over every dist); this suite builds the REAL package
// into a TEMP directory, so it never cleans the package's own dist/ under a concurrent turbo build.
type Guard = {
  ANGULAR_STRIP: RegExp;
  checkSource: (
    code: string,
    format: 'esm' | 'cjs',
    parse: (code: string, format: 'esm' | 'cjs') => void,
  ) => string[];
};

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, '..');
const guardPath = resolve(pkgDir, '../../scripts/check-dist-sourcemaps.mjs');
const parse = (code: string, format: 'esm' | 'cjs'): void => {
  transformSync(code, { format, loader: 'js', logLevel: 'silent' });
};

/**
 * The inlined worker source: since fork P30 the recorder carries it as a plain string literal (esbuild picks the quote), the
 * one that holds the worker's `onmessage` handler and `convertToBlob` call; evaluated.
 */
function extractWorker(code: string): string {
  const literal = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
  for (const m of code.matchAll(literal)) {
    if (m[0].includes('onmessage') && m[0].includes('convertToBlob')) {
      return vm.runInNewContext(m[0]) as string;
    }
  }
  throw new Error('inlined worker literal not found');
}

describe('dist source-map-comment guard', () => {
  let guard: Guard;
  beforeAll(async () => {
    guard = (await import(pathToFileURL(guardPath).href)) as Guard;
  });

  it('flags the beta.6 shape: a comment at column 0 closing a template literal on the same line', () => {
    const bad = 'const w = `x();\n//# sourceMappingURL=w.js.map`;\nexport { w };\n';
    const problems = guard.checkSource(bad, 'esm', parse);
    expect(problems.some((p) => /followed by more code/.test(p))).toBe(true);
    expect(problems.some((p) => /does not parse/.test(p))).toBe(true);
  });

  it('accepts a trailing run of comments (tsup duplicates it) and a single one', () => {
    const dup = 'a();\n//# sourceMappingURL=i.map\n//# sourceMappingURL=i.map';
    expect(guard.checkSource(dup, 'esm', parse)).toEqual([]);
    expect(guard.checkSource('a();\n//# sourceMappingURL=i.map\n', 'esm', parse)).toEqual([]);
  });

  describe('the built package', () => {
    let outDir: string;
    beforeAll(() => {
      outDir = mkdtempSync(join(tmpdir(), 'rrweb-dist-'));
      execFileSync('pnpm', ['exec', 'tsup', '--out-dir', outDir], {
        cwd: pkgDir,
        stdio: 'pipe',
        env: { ...process.env, BUGSEE_RRWEB_OUT_DIR: outDir },
      });
    }, 120_000);
    afterAll(() => rmSync(outDir, { recursive: true, force: true }));

    // Issue #263: rrweb's own dependency `@types/css-font-loading-module` is an ambient global that collides
    // with lib.dom (TS2717/TS2403) for a consumer with `skipLibCheck: false`. The rrweb TYPES are therefore
    // inlined into the .d.ts and `rrweb`/`@rrweb/types` are build-only, so no ambient @types package is shipped (the inlined `declare global` Window.FontFace is satisfied by lib.dom).
    for (const file of ['index.d.ts', 'index.d.cts']) {
      it(`${file} is self-contained: no bare imports, no ambient references`, () => {
        const dts = readFileSync(join(outDir, file), 'utf8');
        expect(dts).not.toMatch(/from\s+['"][^./]/);
        expect(dts).not.toMatch(/\/\/\/\s*<reference/);
        expect(dts).not.toContain('css-font-loading-module');
      });
    }

    // ONE tsc run type-checks every consumer file against the built d.ts (lib.dom, skipLibCheck: false): the
    // CLI has a multi-second cold-start under CI load, and three separate invocations (one per test) once blew
    // the 30 s default timeout (CI run 46652244485). Per-file diagnostics are split below; the 120 s hook
    // timeout is the safety net for a loaded runner, not the fix.
    let tsc: { out: string; lines: string[] };
    beforeAll(() => {
      writeFileSync(
        join(outDir, 'consumer.ts'),
        "import type { EventType, eventWithTime } from './index';\n" +
          'export type Full = { type: EventType.FullSnapshot };\n' +
          'export type Names = keyof typeof EventType;\n' +
          "import { record } from './index';\n" +
          'const events: eventWithTime[] = [];\n' +
          'record({ emit(e) { events.push(e); } });\n' +
          'export const t: EventType = 2 as EventType.FullSnapshot;\n' +
          'export const ok: Full extends Pick<eventWithTime, "type"> ? true : false = true;\n',
      );
      // a value use of EventType must NOT compile: the JS exports no `EventType` (type-only)
      writeFileSync(
        join(outDir, 'value.ts'),
        "import { EventType } from './index';\nexport const v = EventType.FullSnapshot;\n",
      );
      let out = '';
      try {
        execFileSync(
          resolve(pkgDir, '../../node_modules/.bin/tsc'),
          [
            '--noEmit',
            '--skipLibCheck',
            'false',
            '--lib',
            'es2022,dom',
            '--target',
            'es2022',
            // cwd = the temp dir, so no ambient @types/* from the workspace are auto-included.
            'index.d.ts',
            'consumer.ts',
            'value.ts',
          ],
          { cwd: outDir, stdio: 'pipe' },
        );
      } catch (e) {
        out = String((e as { stdout?: Buffer }).stdout);
      }
      tsc = { out, lines: out.split('\n').filter((l) => /\berror TS\d+/.test(l)) };
    }, 120_000);

    it('keeps EventType member access usable in type position without a runtime value', () => {
      // consumer.ts (type-position use) is clean; value.ts (value use) is rejected with TS1362 and nothing else
      expect(tsc.lines.filter((l) => l.startsWith('consumer.ts'))).toEqual([]);
      const valueErrors = tsc.lines.filter((l) => l.startsWith('value.ts'));
      expect(valueErrors.length).toBeGreaterThan(0);
      expect(valueErrors.every((l) => l.includes('TS1362'))).toBe(true);
    });

    it('inlines exactly one copy of the rrweb types', () => {
      const dts = readFileSync(join(outDir, 'index.d.ts'), 'utf8');
      expect(dts.match(/declare enum EventType\b/g)).toHaveLength(1);
      // the inlined rrweb `recordOptions` plus the Bugsee-augmented alias of it
      expect(dts.match(/\btype recordOptions(?:\$\d+)?<T/g)).toHaveLength(2);
    });

    it('d.ts value exports match the JS exports (EventType is type-only)', () => {
      const dts = readFileSync(join(outDir, 'index.d.ts'), 'utf8');
      expect(dts).toMatch(/^export \{ record \};$/m);
      expect(dts).toMatch(/^export type \{[^}]*\bEventType\b[^}]*\};$/m);
    });

    it('declares no runtime dependencies (rrweb is build-only)', () => {
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      expect(pkg.dependencies).toBeUndefined();
    });

    it('index.d.ts type-checks under lib.dom with skipLibCheck: false', () => {
      expect(tsc.lines.filter((l) => l.startsWith('index.d.ts'))).toEqual([]);
      // the run really executed (value.ts's expected TS1362 proves tsc ran and reported)
      expect(tsc.out).toContain('TS1362');
      // catch-all (as strict as the former one-file-per-run form): the ONLY diagnostic anywhere, including
      // unprefixed option errors and errors located in lib/@types files, is value.ts's expected TS1362
      expect(tsc.lines.length).toBeGreaterThan(0);
      expect(tsc.lines.every((l) => l.startsWith('value.ts') && l.includes('TS1362'))).toBe(true);
    });

    for (const [file, format] of [
      ['index.js', 'esm'],
      ['index.cjs', 'cjs'],
    ] as const) {
      it(`${file} survives Angular's source-map stripping and keeps one trailing comment`, () => {
        const code = readFileSync(join(outDir, file), 'utf8');
        expect(guard.checkSource(code, format, parse)).toEqual([]);
        expect(code.match(/^\/\/# sourceMappingURL=/gm)).toHaveLength(1);
      });

      it(`${file}: the inlined worker survives the stripping, parses and answers messages`, async () => {
        const stripped = readFileSync(join(outDir, file), 'utf8').replace(guard.ANGULAR_STRIP, '');
        const worker = extractWorker(stripped);
        expect(worker).not.toContain('sourceMappingURL');
        // syntax check (node --check equivalent)
        expect(() => new vm.Script(worker)).not.toThrow();
        // behavioural smoke: run it against a fake worker global + OffscreenCanvas and post a message
        const posted: unknown[] = [];
        class FakeCanvas {
          constructor(readonly w: number) {}
          getContext() {
            return { drawImage() {} };
          }
          async convertToBlob() {
            const w = this.w;
            return {
              type: 'image/png',
              arrayBuffer: async () => new Uint8Array([1, 2, 3, w]).buffer,
            };
          }
        }
        const self = {
          postMessage: (m: unknown) => posted.push(m),
          onmessage: undefined as unknown,
        };
        const ctx = vm.createContext({ self, OffscreenCanvas: FakeCanvas, Map, Uint8Array });
        vm.runInContext(worker, ctx);
        const onmessage = self.onmessage as (e: unknown) => Promise<void>;
        await onmessage({
          data: { id: 1, bitmap: { close() {} }, width: 5, height: 5, dataURLOptions: {} },
        });
        expect(posted).toHaveLength(1);
        expect(JSON.stringify(posted[0])).toContain('"id":1');
      });
    }
  });
});
