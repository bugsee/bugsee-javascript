import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../../../scripts/pr-metrics/cli.mjs';
import {
  collectCoverage,
  collectSizes,
  formatBytes,
  formatBytesDelta,
  formatPointDelta,
  MARKER,
  mergeMetrics,
  percent,
  renderComment,
  sanitizeCoverage,
  sanitizeSizes,
  summarizeIstanbul,
  totalCoverage,
  totalSizes,
} from '../../../scripts/pr-metrics/lib.mjs';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-metrics-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const write = (path: string, content: string | object): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
};

const metric = (covered: number, total: number) => ({ covered, total });
const full = (n = 10) => ({
  statements: metric(n, n),
  branches: metric(n, n),
  functions: metric(n, n),
  lines: metric(n, n),
});

describe('summarizeIstanbul', () => {
  it('counts statements, functions, branches and (istanbul-style) lines, and tolerates files without maps', () => {
    const summary = summarizeIstanbul({
      '/a.ts': {
        s: { '0': 1, '1': 0, '2': 3 },
        f: { '0': 2, '1': 0 },
        b: { '0': [1, 0], '1': [4, 4, 0] },
        // statements 0 and 1 start on the SAME line 1 (one covered: the line is covered); statement 2 is on line 2
        statementMap: {
          '0': { start: { line: 1 } },
          '1': { start: { line: 1 } },
          '2': { start: { line: 2 } },
        },
      },
      '/b.ts': {
        s: { '0': 0 },
        statementMap: { '0': { start: { line: 5 } } },
      },
      '/empty.ts': {},
    });
    expect(summary.statements).toEqual({ covered: 2, total: 4 });
    expect(summary.functions).toEqual({ covered: 1, total: 2 });
    expect(summary.branches).toEqual({ covered: 3, total: 5 });
    expect(summary.lines).toEqual({ covered: 2, total: 3 }); // line 1 (covered), line 2 (covered), line 5 (not)
  });

  it('a statement with no hit count entry counts as a line that did not run', () => {
    const summary = summarizeIstanbul({
      '/a.ts': { s: {}, statementMap: { '0': { start: { line: 1 } } } },
    });
    expect(summary.lines).toEqual({ covered: 0, total: 1 });
  });

  it('an empty report is all zeros', () => {
    expect(summarizeIstanbul({}).statements).toEqual({ covered: 0, total: 0 });
  });
});

describe('collectCoverage', () => {
  it('reads every package that has coverage-final.json, named by its package.json (directory name as the fallback)', () => {
    const root = tmp();
    const file = { '/x.ts': { s: { '0': 1 }, statementMap: { '0': { start: { line: 1 } } } } };
    write(join(root, 'packages/alpha/package.json'), { name: '@bugsee/alpha-pkg' });
    write(join(root, 'packages/alpha/coverage/coverage-final.json'), file);
    write(join(root, 'packages/beta/package.json'), '{ not json');
    write(join(root, 'packages/beta/coverage/coverage-final.json'), file);
    write(join(root, 'packages/gamma/package.json'), { version: '1.0.0' }); // no name
    write(join(root, 'packages/gamma/coverage/coverage-final.json'), file);
    write(join(root, 'packages/delta/package.json'), { name: '@bugsee/delta' }); // no coverage dir
    const { packages } = collectCoverage(root);
    expect(Object.keys(packages).sort()).toEqual([
      '@bugsee/alpha-pkg',
      '@bugsee/beta',
      '@bugsee/gamma',
    ]);
    expect(packages['@bugsee/alpha-pkg']!.statements).toEqual({ covered: 1, total: 1 });
  });

  it('a truncated coverage-final.json skips that package instead of throwing', () => {
    const root = tmp();
    const file = { '/x.ts': { s: { '0': 1 }, statementMap: { '0': { start: { line: 1 } } } } };
    write(join(root, 'packages/ok/package.json'), { name: '@bugsee/ok' });
    write(join(root, 'packages/ok/coverage/coverage-final.json'), file);
    write(join(root, 'packages/cut/package.json'), { name: '@bugsee/cut' });
    write(join(root, 'packages/cut/coverage/coverage-final.json'), '{"/x.ts": {"s": ');
    expect(Object.keys(collectCoverage(root).packages)).toEqual(['@bugsee/ok']);
  });

  it('a workspace without packages/ yields an empty report', () => {
    expect(collectCoverage(tmp())).toEqual({ packages: {} });
  });
});

describe('collectSizes', () => {
  it('sums ESM JavaScript only (not the CJS twin, maps or declarations), raw and per-file gzip', () => {
    const root = tmp();
    const a = 'export const a = "x".repeat(10);\n'.repeat(50);
    const b = 'export const b = 1;\n'.repeat(30);
    write(join(root, 'packages/core/package.json'), { name: '@bugsee/core' });
    write(join(root, 'packages/core/dist/index.js'), a);
    write(join(root, 'packages/core/dist/chunks/part.mjs'), b);
    write(join(root, 'packages/core/dist/index.cjs'), 'module.exports = 1;'.repeat(100));
    write(join(root, 'packages/core/dist/index.js.map'), '{"mappings":"AAAA"}'.repeat(100));
    write(join(root, 'packages/core/dist/index.d.ts'), 'export {};'.repeat(100));
    write(join(root, 'packages/nodist/package.json'), { name: '@bugsee/nodist' });
    write(join(root, 'packages/onlytypes/package.json'), { name: '@bugsee/onlytypes' });
    write(join(root, 'packages/onlytypes/dist/index.d.ts'), 'export {};');
    write(join(root, 'packages/afile'), 'a plain file next to the package directories');
    const { packages } = collectSizes(root);
    expect(Object.keys(packages)).toEqual(['@bugsee/core']);
    expect(packages['@bugsee/core']).toEqual({
      files: 2,
      raw: Buffer.byteLength(a) + Buffer.byteLength(b),
      gzip: gzipSync(a, { level: 9 }).length + gzipSync(b, { level: 9 }).length,
    });
  });

  it('skips a `dist` that is a plain file', () => {
    const root = tmp();
    write(join(root, 'packages/odd/dist'), 'not a directory');
    expect(collectSizes(root)).toEqual({ packages: {} });
  });
});

describe('sanitize (untrusted artifacts)', () => {
  it('keeps well-formed coverage and drops bad names, bad numbers and covered > total', () => {
    const good = full(5);
    const result = sanitizeCoverage({
      packages: {
        '@bugsee/ok': { ...good, extra: 'ignored' },
        '@evil/pkg': good,
        '@bugsee/UPPER': good,
        '@bugsee/x\n## injected': good,
        '@bugsee/neg': { ...good, lines: metric(-1, 5) },
        '@bugsee/float': { ...good, lines: metric(1.5, 5) },
        '@bugsee/over': { ...good, lines: metric(6, 5) },
        '@bugsee/missing': { statements: good.statements },
        '@bugsee/null': null,
        '@bugsee/str': { ...good, lines: { covered: '1', total: '2' } },
      },
    });
    expect(result).toEqual({ packages: { '@bugsee/ok': good } });
  });

  it('keeps well-formed sizes and drops the rest', () => {
    const result = sanitizeSizes({
      packages: {
        '@bugsee/ok': { files: 2, raw: 100, gzip: 40, note: '<script>' },
        'bugsee/no-scope': { files: 1, raw: 1, gzip: 1 },
        '@bugsee/nan': { files: 1, raw: Number.NaN, gzip: 1 },
        '@bugsee/huge': { files: 1, raw: 2 ** 60, gzip: 1 },
        '@bugsee/undef': { files: 1, raw: 1 },
      },
    });
    expect(result).toEqual({ packages: { '@bugsee/ok': { files: 2, raw: 100, gzip: 40 } } });
  });

  it.each([
    undefined,
    null,
    'text',
    42,
    {},
    { packages: null },
  ])('treats %j as an empty report', (input) => {
    expect(sanitizeCoverage(input)).toEqual({ packages: {} });
    expect(sanitizeSizes(input)).toEqual({ packages: {} });
  });
});

describe('numbers', () => {
  it('mergeMetrics unions packages and lets a later file win', () => {
    expect(mergeMetrics([{ packages: { a: 1, b: 2 } }, { packages: { b: 3, c: 4 } }])).toEqual({
      packages: { a: 1, b: 3, c: 4 },
    });
    expect(mergeMetrics([])).toEqual({ packages: {} });
  });

  it('percent: an empty metric is 100%', () => {
    expect(percent(metric(0, 0))).toBe(100);
    expect(percent(metric(1, 4))).toBe(25);
  });

  it('totalCoverage / totalSizes add up the packages', () => {
    const total = totalCoverage({
      packages: { a: full(3), b: { ...full(7), lines: metric(1, 7) } },
    });
    expect(total.statements).toEqual(metric(10, 10));
    expect(total.lines).toEqual(metric(4, 10));
    expect(
      totalSizes({
        packages: { a: { files: 1, raw: 10, gzip: 4 }, b: { files: 2, raw: 5, gzip: 1 } },
      }),
    ).toEqual({
      files: 3,
      raw: 15,
      gzip: 5,
    });
    expect(totalSizes({ packages: {} })).toEqual({ files: 0, raw: 0, gzip: 0 });
  });

  it('formatBytes picks the unit at the 1 KiB and 1 MiB boundaries', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KiB');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(1024 * 1024 - 1)).toBe('1024.0 KiB');
    expect(formatBytes(1024 * 1024)).toBe('1.00 MiB');
    expect(formatBytes(5 * 1024 * 1024 + 524288)).toBe('5.50 MiB');
  });

  it('formatBytesDelta: sign, percentage, zero, and a new package (no base)', () => {
    expect(formatBytesDelta(1100, 1000)).toBe('+100 B (+10%)');
    expect(formatBytesDelta(900, 1000)).toBe('-100 B (-10%)');
    expect(formatBytesDelta(1000, 1000)).toBe('±0');
    expect(formatBytesDelta(2048, 0)).toBe('+2.0 KiB');
    expect(formatBytesDelta(3072, 1024)).toBe('+2.0 KiB (+200%)');
    expect(formatBytesDelta(1001, 100000)).toBe('-96.7 KiB (-99%)');
    expect(formatBytesDelta(100001, 100000)).toBe('+1 B (<0.1%)');
    expect(formatBytesDelta(99999, 100000)).toBe('-1 B (<0.1%)');
  });

  it('formatPointDelta: sign, zero, rounding to 2 places, and nothing to compare', () => {
    expect(formatPointDelta(99.5, 100)).toBe('-0.50 pp');
    expect(formatPointDelta(100, 99.123)).toBe('+0.88 pp');
    expect(formatPointDelta(100, 100)).toBe('±0');
    expect(formatPointDelta(100, 100.001)).toBe('±0');
    expect(formatPointDelta(100, undefined)).toBe('—');
  });
});

describe('renderComment', () => {
  const sizeOf = (gzip: number, raw = gzip * 3) => ({ files: 1, raw, gzip });
  const SHA = 'a'.repeat(40);
  const URL = 'https://github.com/bugsee/bugsee-javascript/actions/runs/123';

  it('starts with the marker the poster updates in place', () => {
    const text = renderComment({ head: {} });
    expect(text.startsWith(`${MARKER}\n## 📊 PR metrics`)).toBe(true);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('with no baseline: absolute numbers, no change column values, and says so', () => {
    const text = renderComment({
      head: {
        coverage: {
          packages: {
            '@bugsee/a': full(10),
            '@bugsee/b': { ...full(10), branches: metric(8, 10) },
          },
        },
        size: { packages: { '@bugsee/a': sizeOf(2048), '@bugsee/b': sizeOf(1024) } },
      },
      base: null,
    });
    expect(text).toContain('No baseline from `main` is available yet');
    expect(text).toContain('| Statements | — | 100.00% | — | 20 / 20 |');
    expect(text).toContain('| Branches | — | 90.00% | — | 18 / 20 |');
    expect(text).toContain('1 of 2 packages below the coverage gate or changed:');
    expect(text).toContain(
      '| `@bugsee/b` | 100.00% (—) | 80.00% (—) | 100.00% (—) | 100.00% (—) |',
    );
    expect(text).not.toContain('_(new)_');
    expect(text).toContain('| **Total (2 packages)** | **9.0 KiB** | **3.0 KiB** | **—** |');
    expect(text).toContain('| `@bugsee/a` | 6.0 KiB | 2.0 KiB | — |');
    expect(text).not.toContain('packages changed');
  });

  it('coverage: everything at 100% and unchanged is one sentence, with the full table collapsed', () => {
    const coverage = { packages: { '@bugsee/a': full(10), '@bugsee/b': full(5) } };
    const text = renderComment({ head: { coverage }, base: { coverage } });
    expect(text).toContain('Compared with the latest `main` run.');
    expect(text).toContain('| Lines | 100.00% | 100.00% | ±0 | 15 / 15 |');
    expect(text).toContain(
      'All 2 packages meet the coverage gate (100% statements, functions and lines; ≥ 90% branches) and are unchanged.',
    );
    expect(text).toContain('<details><summary>All 2 packages</summary>');
  });

  it('coverage: a drop, a new package and a removed package are all reported against the base', () => {
    const base = {
      packages: { '@bugsee/a': full(10), '@bugsee/gone': full(4), '@bugsee/same': full(3) },
    };
    const head = {
      packages: {
        '@bugsee/a': { ...full(10), statements: metric(9, 10) },
        '@bugsee/new': full(2),
        '@bugsee/same': full(3),
      },
    };
    const text = renderComment({
      head: { coverage: head },
      base: { coverage: base },
      baseSha: 'b'.repeat(40),
    });
    expect(text).toContain('Compared with the latest `main` run (`bbbbbbb`).');
    expect(text).toContain('2 of 3 packages below the coverage gate or changed:');
    expect(text).toContain(
      '| `@bugsee/a` | 90.00% (-10.00 pp) | 100.00% (±0) | 100.00% (±0) | 100.00% (±0) |',
    );
    expect(text).toContain('| `@bugsee/new` _(new)_ | 100.00% (—)');
    expect(text).toContain(
      "Not in this run's report (removed by this PR, or its shard did not report): `@bugsee/gone`.",
    );
    expect(text).toContain('report is incomplete');
    // a head that lacks packages is not comparable: no totals delta, which would read as a collapse
    expect(text).toContain('| Statements | — | 93.33% | — | 14 / 15 |');
  });

  it('coverage: a head with no package at all warns instead of passing as 100%', () => {
    const text = renderComment({ head: { coverage: { packages: {} } } });
    expect(text).toContain('report is incomplete');
    expect(text).toContain('No package reported coverage.');
    expect(text).not.toContain('meet the coverage gate');
  });

  it('coverage: a complete head carries no warning', () => {
    const both = { packages: { '@bugsee/a': full(10) } };
    const text = renderComment({ head: { coverage: both }, base: { coverage: both } });
    expect(text).not.toContain('incomplete');
    expect(text).not.toContain("Not in this run's report");
  });

  it('coverage: only the GATE decides what is below par: branches at 90% or more are fine, 100% is required elsewhere', () => {
    const head = {
      packages: {
        '@bugsee/branchy': { ...full(100), branches: metric(98, 100) }, // 98%: meets the 90% branch gate, not news
        '@bugsee/edge': { ...full(100), branches: metric(90, 100) }, // exactly the gate
        '@bugsee/under': { ...full(1000), branches: metric(899, 1000) }, // 89.9%: below
        '@bugsee/stmt': { ...full(100), statements: metric(99, 100) }, // statements are gated at 100
      },
    };
    const text = renderComment({ head: { coverage: head }, base: null });
    expect(text).toContain('2 of 4 packages below the coverage gate or changed:');
    const table = text.split('<details>')[0]!;
    expect(table).toContain('`@bugsee/under`');
    expect(table).toContain('`@bugsee/stmt`');
    expect(table).not.toContain('`@bugsee/branchy`');
    expect(table).not.toContain('`@bugsee/edge`');
  });

  it('coverage: a package that improved is listed (its change is the news)', () => {
    const base = { packages: { '@bugsee/a': { ...full(10), lines: metric(8, 10) } } };
    const head = { packages: { '@bugsee/a': full(10) } };
    const text = renderComment({ head: { coverage: head }, base: { coverage: base } });
    expect(text).toContain('1 of 1 packages below the coverage gate or changed:');
    expect(text).toContain('100.00% (+20.00 pp) |');
  });

  it('sizes: only changed packages in the main table, biggest move first, total with delta, big growth flagged', () => {
    const base = {
      packages: {
        '@bugsee/core': sizeOf(10_000),
        '@bugsee/util': sizeOf(2_000),
        '@bugsee/same': sizeOf(500),
        '@bugsee/old': sizeOf(300),
        '@bugsee/tiny': sizeOf(100),
        '@bugsee/rawonly': sizeOf(400, 1000),
      },
    };
    const head = {
      packages: {
        '@bugsee/core': sizeOf(12_000), // +2000 (+20%): flagged
        '@bugsee/util': sizeOf(1_900), // -100
        '@bugsee/same': sizeOf(500),
        '@bugsee/fresh': sizeOf(700),
        '@bugsee/tiny': sizeOf(160), // +60 (+60%) but under 1 KiB: not flagged
        '@bugsee/rawonly': sizeOf(400, 1200), // only the raw size moved
      },
    };
    const text = renderComment({ head: { size: head }, base: { size: base } });
    expect(text).toContain('6 packages changed (resized, new or removed):');
    const table = text.split('<details>')[0]!;
    const order = [
      '@bugsee/core',
      '@bugsee/fresh',
      '@bugsee/old',
      '@bugsee/util',
      '@bugsee/tiny',
      '@bugsee/rawonly',
    ].map((name) => table.indexOf(`\`${name}\``));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(table).not.toContain('`@bugsee/same`');
    expect(table).toContain('| `@bugsee/core` | 35.2 KiB | 11.7 KiB | +2.0 KiB (+20%) ⚠️ |');
    expect(table).toContain('| `@bugsee/util` | 5.6 KiB | 1.9 KiB | -100 B (-5%) |');
    expect(table).toContain('| `@bugsee/fresh` | 2.1 KiB | 700 B | +700 B _(new)_ |');
    expect(table).toContain('| `@bugsee/old` _(removed)_ | — | — | -300 B |');
    expect(table).toContain('| `@bugsee/tiny` | 480 B | 160 B | +60 B (+60%) |');
    expect(table).toContain('| `@bugsee/rawonly` | 1.2 KiB | 400 B | ±0 |');
    expect(table).toContain('| **Total (6 packages)** |');
    expect(table).toMatch(/\*\*\+2\.3 KiB \(\+17\.7%\)\*\*/);
  });

  it('sizes: packages that moved by the same amount are ordered by name, and a single change reads in the singular', () => {
    const base = {
      packages: { '@bugsee/b': sizeOf(100), '@bugsee/a': sizeOf(100), '@bugsee/c': sizeOf(100) },
    };
    const head = {
      packages: { '@bugsee/b': sizeOf(150), '@bugsee/a': sizeOf(150), '@bugsee/c': sizeOf(100) },
    };
    const table = renderComment({ head: { size: head }, base: { size: base } }).split(
      '<details>',
    )[0]!;
    expect(table.indexOf('`@bugsee/a`')).toBeLessThan(table.indexOf('`@bugsee/b`'));
    const single = renderComment({
      head: { size: { packages: { '@bugsee/a': sizeOf(150) } } },
      base: { size: { packages: { '@bugsee/a': sizeOf(100) } } },
    });
    expect(single).toContain('1 package changed (resized, new or removed):');
  });

  it('sizes: nothing changed is one sentence; the details list every package largest first', () => {
    const sizes = {
      packages: {
        '@bugsee/small': sizeOf(100),
        '@bugsee/big': sizeOf(9000),
        '@bugsee/mid': sizeOf(100),
      },
    };
    const text = renderComment({ head: { size: sizes }, base: { size: sizes } });
    expect(text).toContain('No package changed size.');
    const details = text.split('<details>')[1]!;
    expect(details.indexOf('@bugsee/big')).toBeLessThan(details.indexOf('@bugsee/mid'));
    expect(details.indexOf('@bugsee/mid')).toBeLessThan(details.indexOf('@bugsee/small')); // tie broken by name
  });

  it('a section whose data is missing says so; a baseline that lacks a half just shows absolute numbers for it', () => {
    const text = renderComment({ head: {}, base: { coverage: { packages: {} } } });
    expect(text).toContain(
      '_Not available: the coverage jobs of this run did not produce a report._',
    );
    expect(text).toContain('_Not available: the build job of this run did not produce a report._');
    const half = renderComment({
      head: {
        coverage: { packages: { '@bugsee/a': full() } },
        size: { packages: { '@bugsee/a': sizeOf(100) } },
      },
      base: { coverage: { packages: { '@bugsee/a': full() } } },
    });
    expect(half).toContain('| `@bugsee/a` | 300 B | 100 B | — |');
    expect(half).toContain(
      'All 1 packages meet the coverage gate (100% statements, functions and lines; ≥ 90% branches) and are unchanged.',
    );
  });

  it('footer: only a well-formed commit and run URL are echoed; anything else is dropped (untrusted input)', () => {
    const ok = renderComment({ head: {}, headSha: SHA, runUrl: URL });
    expect(ok).toContain(`<sub>commit \`aaaaaaa\` · [CI run](${URL})</sub>`);
    const bad = renderComment({
      head: {},
      headSha: 'x"><script>',
      baseSha: '`; rm -rf',
      runUrl: 'https://evil.example/x) [click](http://evil',
    });
    expect(bad).not.toContain('<sub>');
    expect(bad).not.toContain('evil');
    expect(bad).not.toContain('script');
    expect(renderComment({ head: {}, runUrl: URL })).toContain(`<sub>[CI run](${URL})</sub>`);
    expect(renderComment({ head: {}, headSha: SHA })).toContain('<sub>commit `aaaaaaa`</sub>');
  });
});

describe('cli', () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { log: (t: string) => out.push(t), error: (t: string) => err.push(t) } };
  };

  it('collect coverage / collect size write the JSON the render step reads', () => {
    const root = tmp();
    write(join(root, 'packages/core/package.json'), { name: '@bugsee/core' });
    write(join(root, 'packages/core/coverage/coverage-final.json'), {
      '/x.ts': { s: { '0': 1 }, statementMap: { '0': { start: { line: 1 } } } },
    });
    write(join(root, 'packages/core/dist/index.js'), 'export const a = 1;\n');
    const logs = io();
    const covOut = join(root, 'out/nested/coverage.json');
    expect(run(['collect', 'coverage', '--root', root, '--out', covOut], logs.io)).toBe(0);
    expect(JSON.parse(readFileSync(covOut, 'utf8')).packages['@bugsee/core'].statements).toEqual({
      covered: 1,
      total: 1,
    });
    const sizeOut = join(root, 'out/size.json');
    expect(run(['collect', 'size', '--root', root, '--out', sizeOut], logs.io)).toBe(0);
    expect(JSON.parse(readFileSync(sizeOut, 'utf8')).packages['@bugsee/core'].files).toBe(1);
    expect(logs.out).toEqual([
      `coverage: 1 package(s) -> ${covOut}`,
      `size: 1 package(s) -> ${sizeOut}`,
    ]);
  });

  it('collect defaults --root to the working directory', () => {
    const logs = io();
    const out = join(tmp(), 'size.json');
    expect(run(['collect', 'size', '--out', out], logs.io)).toBe(0); // the repo's own packages (some built, some not): must not throw
    expect(JSON.parse(readFileSync(out, 'utf8')).packages).toBeTypeOf('object');
  });

  const artifacts = (dir: string, coverage: object[], size: object | null) => {
    for (const [i, c] of coverage.entries())
      write(join(dir, `metrics-coverage-shard${i}/coverage.json`), c);
    if (size) write(join(dir, 'metrics-size/size.json'), size);
  };

  it('render merges the coverage shards, sanitizes, and compares with the base', () => {
    const root = tmp();
    const head = join(root, 'head');
    const base = join(root, 'base');
    artifacts(
      head,
      [
        { packages: { '@bugsee/a': full(10) } },
        { packages: { '@bugsee/b': full(4), '@evil/x': full(1) } },
      ],
      { packages: { '@bugsee/a': { files: 1, raw: 3000, gzip: 1200 } } },
    );
    artifacts(base, [{ packages: { '@bugsee/a': full(10), '@bugsee/b': full(4) } }], {
      packages: { '@bugsee/a': { files: 1, raw: 2000, gzip: 1000 } },
    });
    write(join(head, 'stray-file.txt'), 'a file, not an artifact directory');
    const out = join(root, 'comment.md');
    const logs = io();
    const code = run(
      [
        'render',
        '--head',
        head,
        '--base',
        base,
        '--out',
        out,
        '--head-sha',
        'c'.repeat(40),
        '--base-sha',
        'd'.repeat(40),
        '--run-url',
        'https://github.com/o/r/actions/runs/9',
      ],
      logs.io,
    );
    expect(code).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).toContain('Compared with the latest `main` run (`ddddddd`).');
    expect(text).toContain(
      'All 2 packages meet the coverage gate (100% statements, functions and lines; ≥ 90% branches) and are unchanged.',
    ); // a + b merged from two shards; @evil/x dropped
    expect(text).not.toContain('@evil');
    expect(text).toContain('| `@bugsee/a` | 2.9 KiB | 1.2 KiB | +200 B (+20%) |');
    expect(text).toContain('commit `ccccccc`');
    expect(logs.out).toEqual([`comment -> ${out}`]);
  });

  it('render also reads artifacts that were downloaded flat (a lone artifact: <dir>/<file>)', () => {
    const root = tmp();
    write(join(root, 'head/size.json'), {
      packages: { '@bugsee/a': { files: 1, raw: 3000, gzip: 1200 } },
    });
    write(join(root, 'head/metrics-coverage-x/coverage.json'), {
      packages: { '@bugsee/a': full() },
    });
    const out = join(root, 'c.md');
    expect(run(['render', '--head', join(root, 'head'), '--out', out], io().io)).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).toContain('| `@bugsee/a` | 2.9 KiB | 1.2 KiB | — |');
    expect(text).toContain(
      'All 1 packages meet the coverage gate (100% statements, functions and lines; ≥ 90% branches) and are unchanged.',
    );
  });

  it('render tolerates a missing or corrupt base and head artifacts (the comment says "not available")', () => {
    const root = tmp();
    const head = join(root, 'head');
    write(join(head, 'metrics-size/size.json'), '{ truncated');
    write(join(head, 'metrics-coverage-x/coverage.json'), { packages: { '@bugsee/a': full() } });
    const out = join(root, 'c.md');
    expect(
      run(
        ['render', '--head', head, '--base', join(root, 'does-not-exist'), '--out', out],
        io().io,
      ),
    ).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).toContain('No baseline from `main` is available yet');
    expect(text).toContain('_Not available: the build job of this run did not produce a report._');
    expect(text).toContain('| Statements | — | 100.00% |');
    // a missing head directory: nothing at all
    const out2 = join(root, 'c2.md');
    expect(run(['render', '--head', join(root, 'nope'), '--out', out2], io().io)).toBe(0);
    expect(readFileSync(out2, 'utf8')).toContain('_Not available: the coverage jobs');
  });

  it('usage errors exit 2 with a message and write nothing', () => {
    const cases: string[][] = [
      [],
      ['collect', 'coverage'],
      ['collect', 'bogus', '--out', '/tmp/never-written.json'],
      ['render', '--out', '/tmp/never-written.md'],
      ['frobnicate', '--out', '/tmp/never-written'],
      ['--out', '/tmp/never-written'],
    ];
    for (const argv of cases) {
      const logs = io();
      expect(run(argv, logs.io)).toBe(2);
      expect(logs.err.length).toBe(1);
    }
  });
});
