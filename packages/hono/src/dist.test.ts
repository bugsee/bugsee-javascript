import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Bugsee } from '@bugsee/node';
import { Hono as Hono5 } from 'hono';
import { Hono as Hono4 } from 'hono4';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Gate on the BUILT output (the tests above run against src, which is how a bundled private copy of
// `hono/route` once shipped unnoticed: its own module-private match-result Symbol can never read a user's
// request, so every Hono 5 transaction fell back to the raw path). The package is built into a scratch
// directory with the real tsup preset; the result must contain nothing from `hono` and must name routes on
// real Hono 4 AND 5.
const pkgDir = resolve(fileURLToPath(import.meta.url), '../..');
// A fresh directory per run (concurrent runs do not share it); `.dist-guard*/` is gitignored.
const outDir = mkdtempSync(join(pkgDir, '.dist-guard-'));

describe('built @bugsee/hono', () => {
  let built: typeof import('./index');
  beforeAll(async () => {
    // The tsup CLI in a CHILD PROCESS with cwd = the package: entry and externalization are then resolved from
    // this package.json exactly like the real build, whatever directory the test runner was started from.
    execFileSync(
      'pnpm',
      [
        'exec',
        'tsup',
        '--no-dts',
        '--format',
        'esm',
        '--no-sourcemap',
        '--out-dir',
        outDir,
        '--no-clean',
      ],
      { cwd: pkgDir, stdio: 'pipe' },
    );
    built = (await import(
      /* @vite-ignore */ pathToFileURL(join(outDir, 'index.js')).href
    )) as typeof import('./index');
  }, 60_000);
  afterAll(() => rmSync(outDir, { recursive: true, force: true }));

  it('contains no code from, and no import of, `hono`', () => {
    const files = readdirSync(outDir).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(join(outDir, f), 'utf8');
      expect(text, f).not.toMatch(/from\s*["']hono|import\(\s*["']hono|require\(\s*["']hono/);
      expect(text, f).not.toMatch(/GET_MATCH_RESULT|matchedRoutes\s*=/);
    }
  });

  it.each([
    ['hono 5', Hono5],
    ['hono 4', Hono4],
  ] as const)('names the handling route on real %s', async (_l, H) => {
    const setName = vi.fn();
    const txn = {
      getTraceId: () => 't',
      getSpanId: () => 's',
      isSampled: () => true,
      isFinished: () => false,
      setName,
      setDescription: vi.fn(),
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      getAttributes: () => ({}),
      finish: vi.fn(),
    };
    const store = {
      getCurrent: vi.fn(),
      run: (_c: unknown, fn: () => unknown) => fn(),
      enterWith: vi.fn(),
      setAttribute: vi.fn(),
      setTrace: vi.fn(),
    };
    const client = {
      getServiceProvider: () => ({ getImmediate: () => store }),
      ext: () => ({ startTransaction: () => txn }),
      logException: vi.fn(() => Promise.resolve()),
    } as unknown as Bugsee;
    const app = new (
      H as unknown as new () => {
        use: (p: string, m: never) => void;
        get: (p: string, h: (c: never) => unknown) => void;
        request: (p: string) => Promise<Response>;
      }
    )();
    app.use('*', built.bugseeHono({ getClient: () => client }) as never);
    app.get('/users/:id', (c) => (c as unknown as { text: (s: string) => Response }).text('ok'));
    app.get('*', (c) => (c as unknown as { text: (s: string) => Response }).text('spa'));
    expect((await app.request('/users/7')).status).toBe(200);
    expect(setName).toHaveBeenLastCalledWith('GET /users/:id');
  });
});
