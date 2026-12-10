#!/usr/bin/env node
// CLI for the PR metrics (see lib.mjs).
//
//   node scripts/pr-metrics/cli.mjs collect coverage|size --out FILE [--root DIR]
//       Written by the CI jobs: totals of every package's coverage/coverage-final.json, or the dist/ sizes.
//   node scripts/pr-metrics/cli.mjs render --head DIR [--base DIR] --out FILE [--head-sha S] [--base-sha S] [--run-url U]
//       Written by the reporting workflow. DIR holds the downloaded artifacts: `*/coverage.json` (one per coverage shard) and
//       `*/size.json`. They are UNTRUSTED on a fork's pull request and are sanitized before they reach the markdown.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  collectCoverage,
  collectSizes,
  mergeMetrics,
  renderComment,
  sanitizeCoverage,
  sanitizeSizes,
} from './lib.mjs';

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[++i];
    else positional.push(args[i]);
  }
  return { flags, positional };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined; // missing or not JSON: the metric is "not available", never a crash of the reporting job
  }
}

/**
 * Every `<dir>/<artifact>/<file>` that exists, as parsed JSON. `gh run download --pattern` puts each artifact in its own
 * subdirectory, but a lone artifact may land flat as `<dir>/<file>`; both are read.
 */
function readArtifacts(dir, file) {
  if (!dir || !existsSync(dir)) return [];
  return [
    file,
    ...readdirSync(dir)
      .sort()
      .map((artifact) => join(artifact, file)),
  ]
    .map((relative) => readJson(join(dir, relative)))
    .filter((json) => json !== undefined);
}

function loadMetrics(dir) {
  const coverage = readArtifacts(dir, 'coverage.json').map(sanitizeCoverage);
  const size = readArtifacts(dir, 'size.json').map(sanitizeSizes);
  return {
    coverage: coverage.length > 0 ? mergeMetrics(coverage) : undefined,
    size: size.length > 0 ? mergeMetrics(size) : undefined,
  };
}

const writeOut = (path, text) => {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, text);
};

/** @returns {number} the process exit code */
export function run(argv, io = { log: console.log, error: console.error }) {
  const { flags, positional } = parseFlags(argv);
  const [command, kind] = positional;
  if (!flags.out) {
    io.error(
      'usage: cli.mjs collect coverage|size --out FILE [--root DIR] | render --head DIR [--base DIR] --out FILE',
    );
    return 2;
  }
  if (command === 'collect' && (kind === 'coverage' || kind === 'size')) {
    const root = resolve(flags.root ?? '.');
    const result = kind === 'coverage' ? collectCoverage(root) : collectSizes(root);
    writeOut(flags.out, `${JSON.stringify(result, null, 2)}\n`);
    io.log(`${kind}: ${Object.keys(result.packages).length} package(s) -> ${flags.out}`);
    return 0;
  }
  if (command === 'render' && flags.head) {
    const head = loadMetrics(flags.head);
    const base = flags.base ? loadMetrics(flags.base) : undefined;
    const hasBase = base !== undefined && (base.coverage !== undefined || base.size !== undefined);
    writeOut(
      flags.out,
      renderComment({
        head,
        base: hasBase ? base : null,
        headSha: flags['head-sha'],
        baseSha: flags['base-sha'],
        runUrl: flags['run-url'],
      }),
    );
    io.log(`comment -> ${flags.out}`);
    return 0;
  }
  io.error(`unknown command: ${positional.join(' ') || '(none)'}`);
  return 2;
}

/* v8 ignore next 3 -- the executable entry point; `run` above is what the tests drive */
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = run(process.argv.slice(2));
}
