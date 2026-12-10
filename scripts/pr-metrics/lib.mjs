// PR metrics: test-coverage and package-size numbers, collected in CI and rendered as ONE pull-request comment.
//
// Pure functions only (the CLI in `cli.mjs` does the I/O), so every branch is unit-tested (packages/instrumentation-tests/test/pr-metrics.test.ts).
//
// Two data shapes, both keyed by package name:
//   coverage: { packages: { '@bugsee/core': { statements, branches, functions, lines } } }, each metric { covered, total }
//   size:     { packages: { '@bugsee/core': { files, raw, gzip } } }                         bytes of the ESM JavaScript in dist/
//
// SECURITY: on a fork's pull request the metrics files are produced by the PR's own code, i.e. they are UNTRUSTED input to the
// privileged job that posts the comment. `sanitize*` rebuilds every value from validated fields (a package name is a strict
// `@bugsee/<slug>`, every number a finite non-negative integer) and drops the rest, so nothing from an artifact can reach the
// markdown except those. Never interpolate any other artifact text into the comment.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

/** Hidden marker: the poster finds its previous comment by it and updates that one instead of adding another. */
export const MARKER = '<!-- bugsee-pr-metrics -->';

export const COVERAGE_METRICS = /** @type {const} */ ([
  'statements',
  'branches',
  'functions',
  'lines',
]);

/** The repository's per-package coverage gate (docs/implementation-standards.md): 100% line/function/statement, >= 90% branch. */
export const COVERAGE_GATE = { statements: 100, branches: 90, functions: 100, lines: 100 };

const PACKAGE_NAME = /^@bugsee\/[a-z0-9][a-z0-9-]*$/;
const SHA = /^[0-9a-f]{7,40}$/;
const RUN_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/;

// ── collecting ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Totals of one Istanbul `coverage-final.json` (what vitest's v8 provider writes by default). Lines follow istanbul's own rule:
 * a line is covered when some statement that STARTS on it ran.
 * @param {Record<string, any>} coverageFinal
 */
export function summarizeIstanbul(coverageFinal) {
  const out = {
    statements: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    lines: { covered: 0, total: 0 },
  };
  for (const file of Object.values(coverageFinal)) {
    for (const hits of Object.values(file.s ?? {})) {
      out.statements.total++;
      if (hits > 0) out.statements.covered++;
    }
    for (const hits of Object.values(file.f ?? {})) {
      out.functions.total++;
      if (hits > 0) out.functions.covered++;
    }
    for (const hits of Object.values(file.b ?? {})) {
      for (const hit of hits) {
        out.branches.total++;
        if (hit > 0) out.branches.covered++;
      }
    }
    /** @type {Map<number, number>} */
    const lines = new Map();
    for (const [id, location] of Object.entries(file.statementMap ?? {})) {
      const line = location.start.line;
      lines.set(line, Math.max(lines.get(line) ?? 0, file.s?.[id] ?? 0));
    }
    for (const hits of lines.values()) {
      out.lines.total++;
      if (hits > 0) out.lines.covered++;
    }
  }
  return out;
}

/** The package name of `packages/<dir>`, falling back to `@bugsee/<dir>` when it has no readable package.json. */
function packageName(root, dir) {
  try {
    const name = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')).name;
    if (typeof name === 'string') return name;
  } catch {
    // no / unreadable package.json: the directory name stands in
  }
  return `@bugsee/${dir}`;
}

const packageDirs = (root) =>
  existsSync(join(root, 'packages')) ? readdirSync(join(root, 'packages')).sort() : [];

/** Coverage of every package under `<root>/packages` that has a `coverage/coverage-final.json`. */
export function collectCoverage(root) {
  const packages = {};
  for (const dir of packageDirs(root)) {
    const file = join(root, 'packages', dir, 'coverage', 'coverage-final.json');
    if (!existsSync(file)) continue;
    try {
      packages[packageName(root, dir)] = summarizeIstanbul(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      // a truncated report (a killed test run) is a package without numbers, not a failed collector
    }
  }
  return { packages };
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

/** What a consumer's bundler reads: ESM JavaScript (`.js`/`.mjs`). Not the CJS twin, source maps or declarations — they would double-count. */
const SHIPPED_JS = /\.m?js$/;

/** Raw and gzip (level 9, per file) bytes of the ESM JavaScript of every package's `dist/` under `<root>/packages`. */
export function collectSizes(root) {
  const packages = {};
  for (const dir of packageDirs(root)) {
    const dist = join(root, 'packages', dir, 'dist');
    if (!existsSync(dist) || !statSync(dist).isDirectory()) continue;
    let files = 0;
    let raw = 0;
    let gzip = 0;
    for (const path of walk(dist)) {
      if (!SHIPPED_JS.test(path)) continue;
      const bytes = readFileSync(path);
      files++;
      raw += bytes.length;
      gzip += gzipSync(bytes, { level: 9 }).length;
    }
    if (files > 0) packages[packageName(root, dir)] = { files, raw, gzip };
  }
  return { packages };
}

// ── untrusted input ───────────────────────────────────────────────────────────────────────────────────────

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);

function sanitizeMetric(value) {
  const covered = count(value?.covered);
  const total = count(value?.total);
  return covered === undefined || total === undefined || covered > total
    ? undefined
    : { covered, total };
}

/** Rebuild a coverage file from validated fields only; anything malformed is dropped. */
export function sanitizeCoverage(input) {
  const packages = {};
  for (const [name, entry] of Object.entries(input?.packages ?? {})) {
    if (!PACKAGE_NAME.test(name)) continue;
    const metrics = COVERAGE_METRICS.map((metric) => sanitizeMetric(entry?.[metric]));
    if (metrics.every((metric) => metric !== undefined)) {
      packages[name] = Object.fromEntries(
        COVERAGE_METRICS.map((metric, i) => [metric, metrics[i]]),
      );
    }
  }
  return { packages };
}

/** Rebuild a size file from validated fields only; anything malformed is dropped. */
export function sanitizeSizes(input) {
  const packages = {};
  for (const [name, entry] of Object.entries(input?.packages ?? {})) {
    if (!PACKAGE_NAME.test(name)) continue;
    const [files, raw, gzip] = [count(entry?.files), count(entry?.raw), count(entry?.gzip)];
    if (files !== undefined && raw !== undefined && gzip !== undefined)
      packages[name] = { files, raw, gzip };
  }
  return { packages };
}

/** The union of several metrics files (the coverage shards each hold their own packages). A later file wins on a clash. */
export function mergeMetrics(files) {
  return { packages: Object.assign({}, ...files.map((file) => file.packages)) };
}

// ── numbers ───────────────────────────────────────────────────────────────────────────────────────────────

export const percent = ({ covered, total }) => (total === 0 ? 100 : (covered / total) * 100);

/** Sum of one coverage metric over every package. */
export function totalCoverage(coverage) {
  const out = {};
  for (const metric of COVERAGE_METRICS) {
    out[metric] = { covered: 0, total: 0 };
    for (const entry of Object.values(coverage.packages)) {
      out[metric].covered += entry[metric].covered;
      out[metric].total += entry[metric].total;
    }
  }
  return out;
}

export function totalSizes(sizes) {
  const out = { files: 0, raw: 0, gzip: 0 };
  for (const entry of Object.values(sizes.packages)) {
    out.files += entry.files;
    out.raw += entry.raw;
    out.gzip += entry.gzip;
  }
  return out;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

const signed = (n) => (n > 0 ? `+${n}` : `${n}`);

/** `+1.2 KiB (+3.4%)`, `-80 B (-0.1%)`, `+1 B (<0.1%)`, `±0`. A new package (no base) has no percentage. */
export function formatBytesDelta(head, base) {
  const delta = head - base;
  if (delta === 0) return '±0';
  const sign = delta > 0 ? '+' : '-';
  const bytes = `${sign}${formatBytes(Math.abs(delta))}`;
  if (base === 0) return bytes;
  const rounded = Number(((delta / base) * 100).toFixed(1));
  return `${bytes} (${rounded === 0 ? '<0.1' : signed(rounded)}%)`;
}

/** Percentage-point difference, `+0.12 pp` / `-1.50 pp` / `±0`, or `—` when there is nothing to compare with. */
export function formatPointDelta(head, base) {
  if (base === undefined) return '—';
  const delta = Number((head - base).toFixed(2));
  return delta === 0 ? '±0' : `${delta > 0 ? '+' : ''}${delta.toFixed(2)} pp`;
}

const pct = (value) => `${value.toFixed(2)}%`;

// ── rendering ─────────────────────────────────────────────────────────────────────────────────────────────

const METRIC_LABEL = {
  statements: 'Statements',
  branches: 'Branches',
  functions: 'Functions',
  lines: 'Lines',
};

function renderCoverage(head, base) {
  const total = totalCoverage(head);
  // A head that lacks packages `main` has is not comparable: a coverage shard that did not report (it died, or its tests failed
  // and vitest wrote no report) looks the same as a package this PR deleted. Say so, and compare no totals.
  const missing = base ? Object.keys(base.packages).filter((name) => !head.packages[name]) : [];
  const incomplete = missing.length > 0 || Object.keys(head.packages).length === 0;
  const baseTotal = base && !incomplete ? totalCoverage(base) : undefined;
  const lines = ['### Test coverage', ''];
  if (incomplete)
    lines.push(
      "> ⚠️ **This run's coverage report is incomplete** — a coverage shard may not have reported (check the CI run), or this PR removed packages. Totals are not compared with `main`.",
      '',
    );
  lines.push('| | Base | Head | Δ | Covered / total |', '|---|--:|--:|--:|--:|');
  for (const metric of COVERAGE_METRICS) {
    const now = percent(total[metric]);
    const before = baseTotal ? percent(baseTotal[metric]) : undefined;
    const counts = `${total[metric].covered} / ${total[metric].total}`;
    lines.push(
      `| ${METRIC_LABEL[metric]} | ${before === undefined ? '—' : pct(before)} | ${pct(now)} | ${formatPointDelta(now, before)} | ${counts} |`,
    );
  }

  // Which packages deserve a row: below the coverage gate on any metric (branches are gated at 90, not 100, so a package at 98% is
  // fine and not news), new to the report, or whose coverage moved against the base.
  const names = Object.keys(head.packages).sort();
  const interesting = names.filter((name) => {
    const entry = head.packages[name];
    const before = base?.packages[name];
    if (base !== undefined && before === undefined) return true; // a package new to the report is a change
    return COVERAGE_METRICS.some((metric) => {
      const now = percent(entry[metric]);
      return (
        now < COVERAGE_GATE[metric] ||
        (before !== undefined &&
          Number(percent(before[metric]).toFixed(2)) !== Number(now.toFixed(2)))
      );
    });
  });
  const row = (name) => {
    const entry = head.packages[name];
    const before = base?.packages[name];
    const cells = COVERAGE_METRICS.map((metric) => {
      const now = percent(entry[metric]);
      return `${pct(now)} (${formatPointDelta(now, before ? percent(before[metric]) : undefined)})`;
    });
    return `| \`${name}\`${base && !before ? ' _(new)_' : ''} | ${cells.join(' | ')} |`;
  };
  const header = [
    '| Package | Statements | Branches | Functions | Lines |',
    '|---|--:|--:|--:|--:|',
  ];
  lines.push('');
  if (names.length === 0) {
    lines.push('No package reported coverage.');
  } else if (interesting.length === 0) {
    lines.push(
      `All ${names.length} packages meet the coverage gate (100% statements, functions and lines; ≥ 90% branches) and are unchanged.`,
    );
  } else {
    lines.push(
      `${interesting.length} of ${names.length} packages below the coverage gate or changed:`,
      '',
      ...header,
      ...interesting.map(row),
    );
  }
  if (missing.length > 0)
    lines.push(
      '',
      `Not in this run's report (removed by this PR, or its shard did not report): ${missing
        .sort()
        .map((name) => `\`${name}\``)
        .join(', ')}.`,
    );
  lines.push(
    '',
    `<details><summary>All ${names.length} packages</summary>`,
    '',
    ...header,
    ...names.map(row),
    '',
    '</details>',
  );
  return lines;
}

/** Growth worth a flag: more than 5% AND more than 1 KiB gzip. */
const grewALot = (head, base) =>
  head.gzip - base.gzip > 1024 && (head.gzip - base.gzip) / Math.max(base.gzip, 1) > 0.05;

function renderSizes(head, base) {
  const total = totalSizes(head);
  const baseTotal = base ? totalSizes(base) : undefined;
  const lines = [
    '### Package sizes',
    '',
    "ESM JavaScript of each package's `dist/` (no source maps, declarations or CJS twin). gzip is level 9, per file.",
    '',
  ];
  const names = Object.keys(head.packages);
  const gone = base ? Object.keys(base.packages).filter((name) => !head.packages[name]) : [];
  const changed = [...names, ...gone].filter((name) => {
    const now = head.packages[name];
    const before = base?.packages[name];
    return (
      base !== undefined && (!now || !before || now.raw !== before.raw || now.gzip !== before.gzip)
    );
  });
  changed.sort((a, b) => {
    const move = (name) =>
      Math.abs((head.packages[name]?.gzip ?? 0) - (base.packages[name]?.gzip ?? 0));
    return move(b) - move(a) || a.localeCompare(b);
  });
  const row = (name) => {
    const now = head.packages[name];
    const before = base?.packages[name];
    if (!now) return `| \`${name}\` _(removed)_ | — | — | -${formatBytes(before.gzip)} |`;
    const flag = before && grewALot(now, before) ? ' ⚠️' : '';
    const delta = !base
      ? '—'
      : before
        ? formatBytesDelta(now.gzip, before.gzip)
        : `+${formatBytes(now.gzip)} _(new)_`;
    return `| \`${name}\` | ${formatBytes(now.raw)} | ${formatBytes(now.gzip)} | ${delta}${flag} |`;
  };
  const header = ['| Package | Raw | gzip | Δ gzip |', '|---|--:|--:|--:|'];
  const totalRow = `| **Total (${names.length} packages)** | **${formatBytes(total.raw)}** | **${formatBytes(total.gzip)}** | **${
    baseTotal ? formatBytesDelta(total.gzip, baseTotal.gzip) : '—'
  }** |`;
  if (!base) {
    lines.push(...header, totalRow);
  } else if (changed.length === 0) {
    lines.push('No package changed size.', '', ...header, totalRow);
  } else {
    lines.push(
      `${changed.length} package${changed.length === 1 ? '' : 's'} changed (resized, new or removed):`,
      '',
      ...header,
      ...changed.map(row),
      totalRow,
    );
  }
  const bySize = [...names].sort(
    (a, b) => head.packages[b].gzip - head.packages[a].gzip || a.localeCompare(b),
  );
  lines.push(
    '',
    `<details><summary>All ${names.length} packages</summary>`,
    '',
    ...header,
    ...bySize.map(row),
    totalRow,
    '',
    '</details>',
  );
  return lines;
}

/**
 * The whole comment. `head` / `base` are `{ coverage?, size? }` (already sanitized); a missing half renders as "not available".
 * @param {{ head: { coverage?: any, size?: any }, base?: { coverage?: any, size?: any } | null, headSha?: string, baseSha?: string, runUrl?: string }} input
 */
export function renderComment({ head, base, headSha, baseSha, runUrl }) {
  const lines = [MARKER, '## 📊 PR metrics', ''];
  const basis = base
    ? `Compared with the latest \`main\` run${baseSha && SHA.test(baseSha) ? ` (\`${baseSha.slice(0, 7)}\`)` : ''}.`
    : 'No baseline from `main` is available yet, so these are absolute numbers with no change column.';
  lines.push(basis, '');
  if (head.coverage) lines.push(...renderCoverage(head.coverage, base?.coverage));
  else
    lines.push(
      '### Test coverage',
      '',
      '_Not available: the coverage jobs of this run did not produce a report._',
    );
  lines.push('');
  if (head.size) lines.push(...renderSizes(head.size, base?.size));
  else
    lines.push(
      '### Package sizes',
      '',
      '_Not available: the build job of this run did not produce a report._',
    );
  const foot = [];
  if (headSha && SHA.test(headSha)) foot.push(`commit \`${headSha.slice(0, 7)}\``);
  if (runUrl && RUN_URL.test(runUrl)) foot.push(`[CI run](${runUrl})`);
  if (foot.length > 0) lines.push('', `<sub>${foot.join(' · ')}</sub>`);
  return `${lines.join('\n')}\n`;
}
