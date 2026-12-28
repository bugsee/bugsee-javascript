import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  check as checkInlining,
  inlinedPackages,
  report as reportInlining,
} from '../../../scripts/check-dist-inlining.mjs';
import { distDirs } from '../../../scripts/check-dist-sourcemaps.mjs';
import {
  check as checkRuntimeDeps,
  report as reportRuntimeDeps,
  runtimeBugseeImports,
} from '../../../scripts/check-runtime-deps.mjs';

// A package that imports another @bugsee package at runtime without declaring it as a dependency INLINES it into its dist, with a
// private copy of that package's module state (the published @bugsee/react lost every React component stack to a private copy of
// core's registry). The workspace resolves every package to `src`, so no other test sees it.
describe('check-runtime-deps: every runtime @bugsee/* import is a declared dependency or peer', () => {
  it('holds for every package of the workspace', () => {
    expect(checkRuntimeDeps()).toEqual([]);
  });

  it('finds value imports, re-exports, side-effect, dynamic and require imports, subpaths included', () => {
    const source = [
      "import { a } from '@bugsee/one';",
      "import * as ns from '@bugsee/two/sub';",
      "export { b } from '@bugsee/three';",
      "export * from '@bugsee/four';",
      "import '@bugsee/five';",
      "const lazy = () => import('@bugsee/six');",
      "const cjs = require('@bugsee/seven');",
      "import def, { type T } from '@bugsee/eight';",
      "import { type T2, c } from '@bugsee/nine';",
      'import {\n  d,\n  e,\n} from "@bugsee/ten";',
    ].join('\n');
    expect([...runtimeBugseeImports(source)].sort()).toEqual(
      ['eight', 'five', 'four', 'nine', 'one', 'seven', 'six', 'ten', 'three', 'two'].map(
        (n) => `@bugsee/${n}`,
      ),
    );
  });

  it('ignores imports that are erased (type-only) and packages that are not @bugsee', () => {
    const source = [
      "import type { A } from '@bugsee/types-only';",
      "export type { B } from '@bugsee/types-only2';",
      "import { type C, type D } from '@bugsee/all-type';",
      "import { x } from 'react';",
      "import { y } from '@other/bugsee';",
    ].join('\n');
    expect([...runtimeBugseeImports(source)]).toEqual([]);
  });

  it('reports a runtime import that is only a devDependency; declared deps, peers, self-imports, tests and private packages pass', () => {
    const ws = mkdtempSync(join(tmpdir(), 'runtime-deps-'));
    try {
      const pkg = (dir: string, json: object, files: Record<string, string>): void => {
        mkdirSync(join(ws, 'packages', dir, 'src'), { recursive: true });
        writeFileSync(join(ws, 'packages', dir, 'package.json'), JSON.stringify(json));
        for (const [name, body] of Object.entries(files))
          writeFileSync(join(ws, 'packages', dir, 'src', name), body);
      };
      pkg(
        'adapter',
        {
          name: '@bugsee/adapter',
          dependencies: { '@bugsee/util': '1' },
          peerDependencies: { '@bugsee/browser': '1' },
          devDependencies: { '@bugsee/core': '1' },
        },
        {
          'index.ts': [
            "import { a } from '@bugsee/core';",
            "import { b } from '@bugsee/util';",
            "import { c } from '@bugsee/browser';",
            "import { d } from '@bugsee/adapter/sub';",
          ].join('\n'),
          'index.test.ts': "import { e } from '@bugsee/testing';",
        },
      );
      mkdirSync(join(ws, 'packages', 'adapter', 'src', 'node_modules', 'vendored'), {
        recursive: true,
      });
      writeFileSync(
        join(ws, 'packages', 'adapter', 'src', 'node_modules', 'vendored', 'index.ts'),
        "import { g } from '@bugsee/core';",
      );
      pkg(
        'harness',
        { name: '@bugsee/harness', private: true },
        { 'index.ts': "import { f } from '@bugsee/core';" },
      );
      mkdirSync(join(ws, 'packages', 'no-manifest'));
      pkg('no-src', { name: '@bugsee/no-src' }, {});
      rmSync(join(ws, 'packages', 'no-src', 'src'), { recursive: true });
      const errors = checkRuntimeDeps(ws);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(
        /^packages\/adapter\/src\/index\.ts: imports @bugsee\/core at runtime, but @bugsee\/adapter/,
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('check-dist-inlining: no built dist carries a copy of another workspace package', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("names the other workspace packages a map's sources reach, outside node_modules and URL schemes", () => {
    const packagesDir = '/repo/packages';
    const map = '/repo/packages/react/dist/index.js.map';
    expect(
      inlinedPackages(
        map,
        [
          '../src/report.ts', // its own
          '../../core/src/crash.ts', // core: inlined
          '../../core/src/stack.ts',
          '../../web-adapter/node_modules/x/index.js', // a third party under node_modules
          '../../../node_modules/.pnpm/y/index.js', // outside packages/
          'webpack://app/src/a.ts',
          'webpack:/../../../web-adapter/src/b.ts', // a URL scheme is never a path, even one that would resolve into a package
          null,
        ],
        'react',
        packagesDir,
      ),
    ).toEqual(['core']);
  });

  it('reports every map that inlines, and counts the maps it read; an unreadable map is a problem too', () => {
    dir = mkdtempSync(join(tmpdir(), 'dist-inlining-'));
    const write = (pkg: string, file: string, sources: unknown): void => {
      mkdirSync(join(dir as string, pkg, 'dist'), { recursive: true });
      writeFileSync(
        join(dir as string, pkg, 'dist', file),
        typeof sources === 'string' ? sources : JSON.stringify({ sources }),
      );
    };
    write('react', 'index.js.map', ['../src/report.ts', '../../core/src/crash.ts']);
    write('core', 'index.js.map', ['../src/crash.ts']);
    write('broken', 'index.js.map', '{not json');
    write('core', 'index.js', 'not a map: never read');
    write('nosources', 'index.js.map', '{"version":3}'); // a map without `sources` inlines nothing
    mkdirSync(join(dir, 'vue', 'dist', 'esm'), { recursive: true }); // maps in a nested dist directory are read too
    writeFileSync(
      join(dir, 'vue', 'dist', 'esm', 'index.mjs.map'),
      JSON.stringify({ sources: ['../../../util/src/a.ts'] }),
    );
    mkdirSync(join(dir, 'nodist'));
    const { errors, scanned } = checkInlining(dir);
    expect(scanned).toBe(5);
    expect(errors).toHaveLength(3);
    expect(errors.find((e) => e.includes('react'))).toMatch(/inlines packages\/core/);
    expect(errors.find((e) => e.includes('broken'))).toMatch(/unreadable source map/);
    expect(errors.find((e) => e.includes('vue'))).toMatch(
      /esm.index\.mjs\.map: inlines packages\/util/,
    );
  });

  it("skips the maps of the WebView's injectable scripts, which carry every package on purpose, and nothing else", () => {
    dir = mkdtempSync(join(tmpdir(), 'dist-inlining-'));
    const write = (pkg: string, file: string): void => {
      mkdirSync(join(dir as string, pkg, 'dist'), { recursive: true });
      writeFileSync(
        join(dir as string, pkg, 'dist', file),
        JSON.stringify({ sources: ['../../core/src/crash.ts'] }),
      );
    };
    write('webview', 'bugsee-webview-frame-mask.iife.js.map'); // injected as one string: no module to share a copy with
    write('webview', 'index.js.map'); // the importable build of the same package is held to the rule
    write('react', 'bugsee-react.iife.js.map'); // and so is everybody else's
    const { errors, scanned } = checkInlining(dir);
    expect(scanned).toBe(2);
    expect(errors.map((e) => e.split(': ')[0]?.split(/[\\/]/).pop()).sort()).toEqual([
      'bugsee-react.iife.js.map',
      'index.js.map',
    ]);
  });

  it('skips a `"private": true` package (an e2e app is never published); a public one and one with no manifest are scanned', () => {
    dir = mkdtempSync(join(tmpdir(), 'dist-inlining-'));
    const pkg = (name: string, manifest: object | undefined): void => {
      mkdirSync(join(dir as string, name, 'dist'), { recursive: true });
      writeFileSync(
        join(dir as string, name, 'dist', 'index.js.map'),
        JSON.stringify({ sources: ['../../core/src/crash.ts'] }),
      );
      if (manifest !== undefined)
        writeFileSync(join(dir as string, name, 'package.json'), JSON.stringify(manifest));
    };
    pkg('astro-e2e', { name: '@bugsee/astro-e2e', private: true });
    pkg('react', { name: '@bugsee/react' });
    pkg('no-manifest', undefined);
    const { errors, scanned } = checkInlining(dir);
    expect(scanned).toBe(2);
    const owner = (error: string) =>
      ['astro-e2e', 'react', 'no-manifest'].find((name) => error.includes(join(name, 'dist')));
    expect(errors.map(owner).sort()).toEqual(['no-manifest', 'react']);
  });
});

/** An `io` for a check's `report` that records what it prints. */
const recorder = () => {
  const lines: Array<['log' | 'error', string]> = [];
  return {
    lines,
    io: {
      log: (text: string) => lines.push(['log', text]),
      error: (text: string) => lines.push(['error', text]),
    },
  };
};

// What CI sees: the exit code and the lines. A gate that exits 0 on a problem is no gate.
describe('the checks as commands (report): the exit code and what they print', () => {
  it('check-dist-inlining: fails on a problem (each named, then the count), fails when nothing was built, passes otherwise', () => {
    const failed = recorder();
    expect(
      reportInlining(
        { errors: ['a: inlines packages/core', 'b: unreadable'], scanned: 2 },
        failed.io,
      ),
    ).toBe(1);
    expect(failed.lines).toEqual([
      ['error', 'a: inlines packages/core\nb: unreadable'],
      ['error', '\n2 problem(s).'],
    ]);
    const one = recorder();
    expect(reportInlining({ errors: ['only: inlines packages/util'], scanned: 3 }, one.io)).toBe(1);
    expect(one.lines.at(-1)).toEqual(['error', '\n1 problem(s).']);
    const empty = recorder();
    expect(reportInlining({ errors: [], scanned: 0 }, empty.io)).toBe(1); // nothing built: no proof, so no pass
    expect(empty.lines).toEqual([
      ['error', 'No dist source maps found: build the packages first (pnpm exec turbo run build).'],
    ]);
    const passed = recorder();
    expect(reportInlining({ errors: [], scanned: 181 }, passed.io)).toBe(0);
    expect(passed.lines).toEqual([['log', '181 dist source maps: no package inlines another.']]);
  });

  it('check-runtime-deps: fails on a problem (each named, then the count), passes otherwise', () => {
    const failed = recorder();
    expect(reportRuntimeDeps(['x: imports @bugsee/core'], failed.io)).toBe(1);
    expect(failed.lines).toEqual([
      ['error', 'x: imports @bugsee/core'],
      ['error', '\n1 problem(s).'],
    ]);
    const passed = recorder();
    expect(reportRuntimeDeps([], passed.io)).toBe(0);
    expect(passed.lines).toEqual([
      ['log', 'Every runtime @bugsee/* import is a declared dependency or peer.'],
    ]);
  });

  it('defaults to the console', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(reportRuntimeDeps([])).toBe(0);
      expect(reportInlining({ errors: [], scanned: 1 })).toBe(0);
      expect(log).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });
});

// A PRIVATE package (an e2e app, the harness) is never published, so no consumer strips its source-map comments; a stale build of one
// (astro-e2e's) failed the gate locally on files nothing ships.
describe('check-dist-sourcemaps: scans only the dist of a published package', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('skips a `"private": true` package; keeps a public one, and one whose manifest is missing or unreadable (fail closed)', () => {
    dir = mkdtempSync(join(tmpdir(), 'dist-sourcemaps-'));
    const pkg = (name: string, manifest: string | undefined, dist = true): void => {
      mkdirSync(join(dir as string, name, dist ? 'dist' : 'src'), { recursive: true });
      if (manifest !== undefined)
        writeFileSync(join(dir as string, name, 'package.json'), manifest);
    };
    pkg('public', JSON.stringify({ name: '@bugsee/public' }));
    pkg('explicit-public', JSON.stringify({ name: 'x', private: false }));
    pkg('private-app', JSON.stringify({ name: 'app', private: true }));
    pkg('truthy-not-true', JSON.stringify({ name: 'y', private: 'yes' }));
    pkg('no-manifest', undefined);
    pkg('broken-manifest', '{');
    pkg('no-dist', JSON.stringify({ name: 'z' }), false);
    expect(
      distDirs(dir)
        .map((d: string) => d.slice((dir as string).length + 1))
        .sort(),
    ).toEqual(
      ['broken-manifest', 'explicit-public', 'no-manifest', 'public', 'truthy-not-true'].map(
        (name) => join(name, 'dist'),
      ),
    );
  });

  it('the workspace default is the repo packages/ directory', () => {
    const packages = fileURLToPath(new URL('../../../packages', import.meta.url));
    expect(distDirs()).toEqual(distDirs(packages));
    for (const d of distDirs()) expect(d.startsWith(packages)).toBe(true);
    expect(distDirs()).not.toContain(join(packages, 'instrumentation-tests', 'dist'));
  });
});

// The wiring itself (`process.exitCode = report(check(...))`) runs only as a command, where v8 cannot see: so it is run as one. Each
// script is given a fixture as its argument and judged on what CI judges, its exit code and the line it prints.
describe('the checks as commands (a subprocess): the exit code and the line printed', () => {
  const script = (name: string): string =>
    fileURLToPath(new URL(`../../../scripts/${name}`, import.meta.url));
  const run = (name: string, fixture: string) =>
    spawnSync(process.execPath, [script(name), fixture], { encoding: 'utf8' });
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('check-runtime-deps: exits 1 naming the undeclared import on a failing workspace, 0 with its pass line on a clean one', () => {
    dir = mkdtempSync(join(tmpdir(), 'runtime-deps-cli-'));
    const pkg = (ws: string, deps: Record<string, Record<string, string>>): void => {
      mkdirSync(join(ws, 'packages', 'adapter', 'src'), { recursive: true });
      writeFileSync(
        join(ws, 'packages', 'adapter', 'package.json'),
        JSON.stringify({ name: '@bugsee/adapter', ...deps }),
      );
      writeFileSync(
        join(ws, 'packages', 'adapter', 'src', 'index.ts'),
        "import { a } from '@bugsee/core';",
      );
    };
    const failing = join(dir, 'failing');
    pkg(failing, { devDependencies: { '@bugsee/core': '1' } });
    const failed = run('check-runtime-deps.mjs', failing);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(
      'packages/adapter/src/index.ts: imports @bugsee/core at runtime, but @bugsee/adapter does not declare it',
    );
    expect(failed.stderr).toContain('1 problem(s).');
    const passing = join(dir, 'passing');
    pkg(passing, { dependencies: { '@bugsee/core': '1' } });
    const passed = run('check-runtime-deps.mjs', passing);
    expect(passed.status).toBe(0);
    expect(passed.stdout.trim()).toBe(
      'Every runtime @bugsee/* import is a declared dependency or peer.',
    );
  });

  it('check-dist-sourcemaps: a broken dist of a PRIVATE package is not scanned; the same in a public one exits 1 naming it', () => {
    dir = mkdtempSync(join(tmpdir(), 'dist-sourcemaps-cli-'));
    const broken = 'const w = `x();\n//# sourceMappingURL=w.js.map`;\nexport { w };\n';
    const fixture = (name: string, isPrivate: boolean): string => {
      const packagesDir = join(dir as string, name);
      for (const [pkg, priv, code] of [
        ['app', isPrivate, broken],
        ['lib', false, 'export const a = 1;\n'],
      ] as const) {
        mkdirSync(join(packagesDir, pkg, 'dist'), { recursive: true });
        writeFileSync(
          join(packagesDir, pkg, 'package.json'),
          JSON.stringify({ name: pkg, private: priv }),
        );
        writeFileSync(join(packagesDir, pkg, 'dist', 'index.js'), code);
      }
      return packagesDir;
    };
    const failed = run('check-dist-sourcemaps.mjs', fixture('public', false));
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(
      /app\/dist\/index\.js: sourceMappingURL comment at column 0 on line 2/,
    );
    const passed = run('check-dist-sourcemaps.mjs', fixture('private', true));
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stdout.trim()).toBe('1 dist file(s) safe against source-map-comment stripping.');
  });

  it('check-dist-inlining: exits 1 naming the inlined package on a failing build, 0 with its pass line on a clean one', () => {
    dir = mkdtempSync(join(tmpdir(), 'dist-inlining-cli-'));
    const map = (packagesDir: string, sources: string[]): void => {
      mkdirSync(join(packagesDir, 'react', 'dist'), { recursive: true });
      writeFileSync(
        join(packagesDir, 'react', 'dist', 'index.js.map'),
        JSON.stringify({ sources }),
      );
    };
    const failing = join(dir, 'failing');
    map(failing, ['../src/report.ts', '../../core/src/crash.ts']);
    const failed = run('check-dist-inlining.mjs', failing);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/index\.js\.map: inlines packages\/core/);
    expect(failed.stderr).toContain('1 problem(s).');
    const passing = join(dir, 'passing');
    map(passing, ['../src/report.ts']);
    const passed = run('check-dist-inlining.mjs', passing);
    expect(passed.status).toBe(0);
    expect(passed.stdout.trim()).toBe('1 dist source maps: no package inlines another.');
  });
});
