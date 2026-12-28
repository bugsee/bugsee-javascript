#!/usr/bin/env node
// Release gate: no package's built dist carries a copy of ANOTHER workspace package.
//
// Why: a copy has its own module state. `@bugsee/core` keeps process-wide registries (the SDK's frame locations, the display-only
// context of a reported error, the flood-control marks of a request) that a platform or an adapter writes and the client reads; a
// package that inlines core writes into its own copy and the client never sees it (the published `@bugsee/react` lost every React
// component stack that way). `check-runtime-deps.mjs` keeps the cause out (a runtime import must be a declared dependency, which tsup
// externalizes); this gate checks the RESULT, on what is actually built: every `packages/*/dist/**/*.map` is read and any `sources`
// entry that resolves into `packages/<other>/` (outside a node_modules) is reported.
//
// The webview's self-contained injectable IIFE scripts bundle every @bugsee/* package on purpose (one string, injected into a page that
// has no module loader), so their source maps (`*.iife.js.map`, only the masking-only frame script writes one) are not read here; the
// core registries are keyed on `globalThis` (`shared-registry.ts`) so even that copy shares them.
//
//   pnpm exec turbo run build && node scripts/check-dist-inlining.mjs [packagesDir]   # packagesDir: default, this repository's packages/
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivate } from './check-dist-sourcemaps.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function* maps(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* maps(path);
    else if (name.endsWith('.map')) yield path;
  }
}

/**
 * The other workspace packages (directory names under `packages/`) whose files `sources` (as written in the map at `mapPath`) reach.
 * @param {string} mapPath
 * @param {string[]} sources
 * @param {string} ownDir
 * @param {string} packagesDir
 * @returns {string[]}
 */
export function inlinedPackages(mapPath, sources, ownDir, packagesDir) {
  const found = new Set();
  for (const source of sources) {
    if (typeof source !== 'string' || /^[a-z]+:/i.test(source)) continue; // webpack://, data:, ...
    const path = resolve(dirname(mapPath), source);
    const inPackages = relative(packagesDir, path);
    if (inPackages.startsWith('..') || inPackages.split(sep).includes('node_modules')) continue;
    const owner = inPackages.split(sep)[0];
    if (owner !== undefined && owner !== ownDir) found.add(owner);
  }
  return [...found].sort();
}

export function check(packagesDir = join(root, 'packages')) {
  const errors = [];
  let scanned = 0;
  for (const dir of readdirSync(packagesDir)) {
    const dist = join(packagesDir, dir, 'dist');
    // A private package (an e2e app, the harness) is never published: a stale build of one is not a release problem.
    if (!existsSync(dist) || isPrivate(join(packagesDir, dir, 'package.json'))) continue;
    for (const mapPath of maps(dist)) {
      if (dir === 'webview' && mapPath.endsWith('.iife.js.map')) continue;
      scanned++;
      let sources;
      try {
        sources = JSON.parse(readFileSync(mapPath, 'utf8')).sources ?? [];
      } catch (error) {
        errors.push(`${relative(root, mapPath)}: unreadable source map (${error.message})`);
        continue;
      }
      for (const other of inlinedPackages(mapPath, sources, dir, packagesDir)) {
        errors.push(
          `${relative(root, mapPath)}: inlines packages/${other} (declare it as a dependency so the build keeps it external)`,
        );
      }
    }
  }
  return { errors, scanned };
}

/** The command: print what `check()` found through `io` and return the exit code (1 on a problem, or when no map was built). */
export function report({ errors, scanned }, io = console) {
  if (errors.length) {
    io.error(errors.join('\n'));
    io.error(`\n${errors.length} problem(s).`);
    return 1;
  }
  if (scanned === 0) {
    io.error('No dist source maps found: build the packages first (pnpm exec turbo run build).');
    return 1;
  }
  io.log(`${scanned} dist source maps: no package inlines another.`);
  return 0;
}

/* v8 ignore next 3 -- the command-line entry runs only as a subprocess, which v8 cannot see into: the wiring is held by the
   subprocess tests in packages/instrumentation-tests/test/package-boundaries.test.ts (exit code and line, failing and passing fixture) */
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = report(check(process.argv[2]));
}
