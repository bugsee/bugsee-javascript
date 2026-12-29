import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AMPLE,
  DEFAULT_S,
  GROUPS,
  longestFirst,
  planShards,
  SERIAL,
  shardIds,
  shardOf,
  TIMES,
  WORKERS,
} from './e2e-shards';
import { sliceOfFile } from './slice';

const root = fileURLToPath(new URL('../', import.meta.url));
// every depth, as the unsharded run's `test/**/*.e2e.ts` does
const all = (readdirSync(join(root, 'test'), { recursive: true }) as string[]).map(
  (f) => `test/${f}`,
);
const files = all.filter((f) => f.endsWith('.e2e.ts')).sort();
const read = (f: string): string => readFileSync(join(root, f), 'utf8');

describe('the e2e shard plan', () => {
  const plan = planShards(files, TIMES);

  it('runs every e2e file exactly once', () => {
    expect([...plan.values()].flatMap((s) => s.files).sort()).toEqual(files);
    expect([...plan.keys()]).toEqual(shardIds());
    expect(shardIds()).toHaveLength(GROUPS.serial + GROUPS.parallel);
    for (const [id, s] of plan) expect(s.files.length, `${id} is empty`).toBeGreaterThan(0);
  });

  it('picks up a new file, timed or not, in exactly one shard', () => {
    const added = planShards([...files, 'test/zz-new.e2e.ts'], TIMES);
    expect([...added.values()].filter((s) => s.files.includes('test/zz-new.e2e.ts'))).toHaveLength(
      1,
    );
  });

  it('keeps a file that measures time in a serial shard, and the rest beside each other', () => {
    for (const [id, s] of plan) {
      const serial = id.startsWith('instrumentation-serial-');
      expect(s.workers, id).toBe(serial ? 1 : WORKERS);
      for (const file of s.files) expect(file in SERIAL, `${file} in ${id}`).toBe(serial);
    }
  });

  it('balances each group by time: no shard is over its group`s mean by more than one file', () => {
    for (const group of ['serial', 'parallel']) {
      const loads = [...plan]
        .filter(([id]) => id.startsWith(`instrumentation-${group}-`))
        .map(([, s]) => s.files.map((f) => TIMES[f] ?? DEFAULT_S));
      const total = loads.flat().reduce((a, b) => a + b, 0);
      const longest = Math.max(...loads.flat());
      for (const shard of loads)
        expect(shard.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
          total / loads.length + longest,
        );
    }
  });

  it('lists only files that exist, one reason each, in one list', () => {
    for (const file of [...Object.keys(SERIAL), ...Object.keys(AMPLE), ...Object.keys(TIMES)])
      expect(files, file).toContain(file);
    for (const file of Object.keys(AMPLE)) expect(file in SERIAL, file).toBe(false);
  });

  // A new file that reads a clock, waits a fixed time or bounds a number from above must say where it belongs: beside others
  // it can fail on load, or pass without having seen what it waits for.
  it('every file with a clock, a fixed wait or an upper bound is listed as serial or as having ample room', () => {
    // a split file is one import of its suite: the suite is what holds the assertions
    const source = (f: string): string =>
      read(f) +
      [...read(f).matchAll(/import '\.\/([\w.-]+\.suite)';/g)]
        .map((m) => read(`test/${m[1]}.ts`))
        .join('');
    const timed =
      /performance\.now\(\)|Date\.now\(\)\s*-|toBeLessThan|waitForTimeout\(|\bsleep\(|\bsettle\(|\bwait\(\d|\bdelay\(|setTimeout\(\s*\w+\s*,\s*(?:[\d_]+|[A-Z][A-Z\d_]*)\s*\)/;
    const bounded = files.filter((f) => timed.test(source(f)));
    expect(bounded.length).toBeGreaterThan(50);
    for (const file of bounded)
      expect(file in SERIAL || file in AMPLE, `${file}: add it to SERIAL or AMPLE`).toBe(true);
  });

  // Vitest has no timings on a fresh runner: left to itself it may start the longest file of a parallel shard last.
  it('starts the files of a shard longest first, an untimed one by the default', () => {
    const times = { 'test/a.e2e.ts': 10, 'test/c.e2e.ts': 100 };
    const specs = ['a', 'b', 'c'].map((n) => ({ moduleId: `/r/pkg/test/${n}.e2e.ts` }));
    expect(longestFirst(specs, times).map((s) => s.moduleId.slice(-9))).toEqual([
      'c.e2e.ts'.padStart(9, '/'),
      'b.e2e.ts'.padStart(9, '/'),
      'a.e2e.ts'.padStart(9, '/'),
    ]);
    expect(specs.map((s) => s.moduleId.at(-8))).toEqual(['a', 'b', 'c']); // the input is not reordered
  });

  it('answers a shard by name, ignores other names, and refuses a wrong instrumentation name', () => {
    expect(shardOf('instrumentation-serial-1', files)).toEqual(
      plan.get('instrumentation-serial-1'),
    );
    expect(shardOf(undefined, files)).toBeUndefined();
    expect(shardOf('nextjs-rest', files)).toBeUndefined();
    expect(() => shardOf('instrumentation-serial-99', files)).toThrow(/no such shard/);
  });
});

describe('a suite split into one file per engine or runtime', () => {
  const items = [{ name: 'Chromium' }, { name: 'WebKit' }, { name: 'node' }];

  it('keeps only what the file name says', () => {
    expect(sliceOfFile(items, '/r/test/a.webkit.browser.e2e.ts')).toEqual([{ name: 'WebKit' }]);
    expect(sliceOfFile(items, '/r/test/a.node.e2e.ts')).toEqual([{ name: 'node' }]);
  });

  it('refuses a file name that selects nothing, rather than running no tests', () => {
    expect(() => sliceOfFile(items, '/r/test/a.browser.e2e.ts')).toThrow(/names none of/);
    expect(() => sliceOfFile(items, undefined)).toThrow(/names none of/);
  });
});

describe('the files of a split suite', () => {
  const engines = ['chromium', 'firefox', 'webkit'];
  const SUITES: Record<string, { slices: string[]; suffix: string }> = {
    instrumentation: { slices: ['bun', 'node'], suffix: '' },
    'marker-journal-recovery': { slices: engines, suffix: '.browser' },
    'webview-first-report': { slices: engines, suffix: '.browser' },
    'webview-page-tampering': { slices: engines, suffix: '.browser' },
    'webview-scripted-moves': { slices: engines, suffix: '.browser' },
  };

  it('every suite has one file per engine or runtime, and each file imports its own suite only', () => {
    const suites = all.filter((f) => f.endsWith('.suite.ts')).sort();
    expect(suites).toEqual(
      Object.keys(SUITES)
        .map((s) => `test/${s}.suite.ts`)
        .sort(),
    );
    const expected = new Map<string, string>();
    for (const [name, { slices, suffix }] of Object.entries(SUITES)) {
      const listed = [
        ...read(`test/${name}.suite.ts`).matchAll(/name: '(Chromium|Firefox|WebKit)'/g),
      ];
      if (listed.length > 0)
        expect(
          [...new Set(listed.map((m) => (m[1] as string).toLowerCase()))].sort(),
          name,
        ).toEqual(slices);
      for (const slice of slices) expected.set(`test/${name}.${slice}${suffix}.e2e.ts`, name);
    }
    const importing = files.filter((f) => /^import '[^']*\.suite';$/m.test(read(f)));
    expect(importing).toEqual([...expected.keys()].sort());
    for (const [file, name] of expected)
      expect(read(file).match(/^import .*$/gm), file).toEqual([`import './${name}.suite';`]);
  });
});
