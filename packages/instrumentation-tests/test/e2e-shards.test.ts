import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AMPLE,
  DEFAULT_S,
  GROUPS,
  planShards,
  SERIAL,
  shardIds,
  shardOf,
  TIMES,
  WORKERS,
} from './e2e-shards';
import { sliceOfFile } from './slice';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = (readdirSync(join(root, 'test')) as string[])
  .filter((f) => f.endsWith('.e2e.ts'))
  .map((f) => `test/${f}`)
  .sort();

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

  // A new file that reads a clock or bounds a number from above must say where it belongs: beside others it can fail on load.
  it('every file with a clock or an upper bound is listed as serial or as having ample room', () => {
    const read = (f: string): string => readFileSync(join(root, f), 'utf8');
    // a split file is one import of its suite: the suite is what holds the assertions
    const source = (f: string): string =>
      read(f) +
      [...read(f).matchAll(/import '\.\/([\w.-]+\.suite)';/g)]
        .map((m) => read(`test/${m[1]}.ts`))
        .join('');
    const bounded = files.filter((f) =>
      /performance\.now\(\)|Date\.now\(\)\s*-|toBeLessThan/.test(source(f)),
    );
    expect(bounded.length).toBeGreaterThan(5);
    for (const file of bounded)
      expect(file in SERIAL || file in AMPLE, `${file}: add it to SERIAL or AMPLE`).toBe(true);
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
