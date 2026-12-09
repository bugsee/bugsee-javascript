#!/usr/bin/env node
// Release gate: every RUNTIME import of an `@bugsee/*` package from a package's shipped source is one of its declared `dependencies`,
// `peerDependencies` or `optionalDependencies`, never a devDependency only.
//
// Why: tsup externalizes exactly the declared dependencies (and peers). An `@bugsee/*` package imported at runtime but listed only in
// devDependencies is INLINED into the importer's dist: the published package then carries a private copy of it, with its own module
// state. In the monorepo the `exports` point at `src`, so every package shares one copy and no test sees it. That is how the published
// `@bugsee/react` wrote the React component stack into its private copy of core's registry while the client read core's own: the
// stack was shown nowhere.
//
// Type-only imports (`import type`, `export type`, and named imports that are all `type`) are erased and need no dependency. Test
// files, test helpers and declaration files are not shipped. A package importing itself is fine.
//
//   node scripts/check-runtime-deps.mjs [workspace]   # exits 1 and lists every violation (workspace: default, this repository)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Inlined ON PURPOSE (the package's tsup config lists it in `noExternal`), with the reason. Nothing stateful of the SDK may be here.
 */
const INLINED_ON_PURPOSE = {
  // The vendored rrweb recorder (`file:../../vendor/rrweb-record`): not a published package, it exists only to be bundled.
  '@bugsee/rrweb': ['@bugsee/rrweb-record'],
};

const NOT_SHIPPED =
  /\.(test|spec|test-d|fuzz\.test|test-helper|e2e)\.[cm]?tsx?$|\.d\.ts$|(^|\/)(__tests__|test|tests|e2e)\//;

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'node_modules') out.push(...sourceFiles(path));
    } else if (/\.[cm]?tsx?$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

/** The `@bugsee/*` package names `source` imports at RUNTIME (type-only imports and re-exports dropped). */
export function runtimeBugseeImports(source) {
  const names = new Set();
  const statement =
    /(?:^|[;\n])\s*(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"](@bugsee\/[^'"/]+)(?:\/[^'"]*)?['"]|(?:^|[;\n])\s*import\s*['"](@bugsee\/[^'"/]+)(?:\/[^'"]*)?['"]|\bimport\(\s*['"](@bugsee\/[^'"/]+)(?:\/[^'"]*)?['"]\s*\)|\brequire\(\s*['"](@bugsee\/[^'"/]+)(?:\/[^'"]*)?['"]\s*\)/g;
  for (const match of source.matchAll(statement)) {
    const [, , typeOnly, clause, fromName, sideEffect, dynamic, required] = match;
    if (sideEffect ?? dynamic ?? required) {
      names.add(sideEffect ?? dynamic ?? required);
      continue;
    }
    if (typeOnly) continue;
    // `import { type A, type B } from` is erased too; `import { type A, b }` is not.
    const braces = /^\{([^}]*)\}$/.exec(clause.trim());
    if (braces) {
      const specifiers = braces[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (specifiers.length > 0 && specifiers.every((s) => /^type\s/.test(s))) continue;
    }
    names.add(fromName);
  }
  return names;
}

/** Every violation in the workspace at `workspace` (its `packages/*`). */
export function check(workspace = root) {
  const errors = [];
  for (const dir of readdirSync(join(workspace, 'packages'))) {
    const pkgPath = join(workspace, 'packages', dir, 'package.json');
    let json;
    try {
      json = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch {
      continue;
    }
    if (json.private === true) continue; // test harnesses and fixtures are never published
    const declared = new Set([
      ...Object.keys({
        ...json.dependencies,
        ...json.peerDependencies,
        ...json.optionalDependencies,
      }),
      ...(INLINED_ON_PURPOSE[json.name] ?? []),
    ]);
    let files;
    try {
      files = sourceFiles(join(workspace, 'packages', dir, 'src'));
    } catch {
      continue;
    }
    for (const file of files) {
      const relative = file.slice(workspace.length + 1);
      if (NOT_SHIPPED.test(relative)) continue;
      for (const name of runtimeBugseeImports(readFileSync(file, 'utf8'))) {
        if (name !== json.name && !declared.has(name)) {
          errors.push(
            `${relative}: imports ${name} at runtime, but ${json.name} does not declare it as a dependency or peer (a devDependency is inlined into dist)`,
          );
        }
      }
    }
  }
  return errors;
}

/** The command: print what `check()` found through `io` and return the exit code (1 on a problem). */
export function report(errors, io = console) {
  if (errors.length) {
    io.error(errors.join('\n'));
    io.error(`\n${errors.length} problem(s).`);
    return 1;
  }
  io.log('Every runtime @bugsee/* import is a declared dependency or peer.');
  return 0;
}

/* v8 ignore next 3 -- the command-line entry runs only as a subprocess, which v8 cannot see into: the wiring is held by the
   subprocess tests in packages/instrumentation-tests/test/package-boundaries.test.ts (exit code and line, failing and passing fixture) */
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = report(check(process.argv[2]));
}
