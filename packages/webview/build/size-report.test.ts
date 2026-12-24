import { describe, expect, it } from 'vitest';
import { classify, formatReport, groupSizes, moduleSizes } from './size-report';

const meta = {
  outputs: {
    'dist/x.js': {
      bytes: 100,
      inputs: {
        '../core/src/client.ts': { bytesInOutput: 50 },
        '../../packages/core/src/crash.ts': { bytesInOutput: 20 },
        '../../node_modules/.pnpm/fflate@0.8.4/node_modules/fflate/esm/browser.js': {
          bytesInOutput: 10,
        },
        'src/launch.ts': { bytesInOutput: 5 },
        '../core/src/unused.ts': { bytesInOutput: 0 },
      },
    },
    'dist/y.js': { bytes: 3, inputs: { '../core/src/client.ts': { bytesInOutput: 3 } } },
    'dist/z.js': { bytes: 1 },
  },
};

describe('classify', () => {
  it('groups a workspace module by package, a dependency by name (scoped or not), anything else as other', () => {
    expect(classify('../../packages/core/src/client.ts')).toEqual({
      group: 'core',
      module: 'src/client.ts',
    });
    expect(classify('packages/webview/src/launch.ts')).toEqual({
      group: 'webview',
      module: 'src/launch.ts',
    });
    expect(classify('/n/node_modules/.pnpm/fflate@1/node_modules/fflate/esm/browser.js')).toEqual({
      group: 'npm:fflate',
      module: 'esm/browser.js',
    });
    expect(classify('/n/node_modules/@scope/pkg/dist/a.js')).toEqual({
      group: 'npm:@scope/pkg',
      module: 'dist/a.js',
    });
    expect(classify('src/launch.ts')).toEqual({ group: 'webview', module: 'src/launch.ts' });
    expect(classify('src/x.ts', 'frame')).toEqual({ group: 'frame', module: 'src/x.ts' });
    expect(classify('weird.js')).toEqual({ group: 'other', module: 'weird.js' });
  });
});

describe('moduleSizes', () => {
  it('lists contributing modules largest first, merges a module across outputs, and drops zero-byte ones', () => {
    const sizes = moduleSizes(meta);
    expect(sizes.map((s) => s.bytes)).toEqual([53, 20, 10, 5].sort((a, b) => b - a));
    expect(sizes[0]).toEqual({ group: 'core', module: 'src/client.ts', bytes: 53 });
    expect(sizes.some((s) => s.module === 'src/unused.ts')).toBe(false);
  });
  it('breaks a size tie by module name', () => {
    const tie = moduleSizes({
      outputs: {
        o: {
          bytes: 2,
          inputs: {
            'packages/a/src/b.ts': { bytesInOutput: 1 },
            'packages/a/src/a.ts': { bytesInOutput: 1 },
          },
        },
      },
    });
    expect(tie.map((t) => t.module)).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('groupSizes', () => {
  it('totals per group, largest first, ties by name', () => {
    expect(
      groupSizes([
        { group: 'b', module: 'm', bytes: 5 },
        { group: 'a', module: 'm', bytes: 5 },
        { group: 'c', module: 'm', bytes: 9 },
        { group: 'a', module: 'n', bytes: 1 },
      ]),
    ).toEqual([
      { group: 'c', bytes: 9 },
      { group: 'a', bytes: 6 },
      { group: 'b', bytes: 5 },
    ]);
  });
});

describe('formatReport', () => {
  it('prints the total, the per-package split with percentages and the largest modules', () => {
    const text = formatReport('bundle', meta, 2);
    expect(text).toContain('bundle: 88 B in 4 modules');
    expect(text).toMatch(/by package:\n\s+73\s+83\.0%\s+core/);
    expect(text).toContain('largest 2 modules:');
    expect(text).toContain('53  core/src/client.ts');
    expect(text).not.toContain('src/launch.ts');
  });
  it('shows fewer modules than asked when there are fewer', () => {
    expect(formatReport('bundle', meta)).toContain('largest 4 modules:');
  });
});
