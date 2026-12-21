// Unit tests for the pure parts of the replay-capture benchmark (#472): the synthetic DOM and the statistics.
// The page script and the runner need a real Chromium and are exercised by running the benchmark itself.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import type { RunResult } from '../bench/replay-capture/page';
import { fmt, summarize } from '../bench/replay-capture/stats';
import {
  buildPage,
  buildRow,
  buildRows,
  CONTROL_TEXT,
  DEFAULT_ROW_SHAPE,
  SECRET_MARKER,
} from '../bench/replay-capture/synthetic-dom';
import { invalidReasons } from '../bench/replay-capture/validate';

const parse = (html: string) => new JSDOM(html).window.document;

describe('synthetic DOM', () => {
  it('builds rows of 80-120 elements, as described in #467', () => {
    const doc = parse(`<table><tbody>${buildRow(7)}</tbody></table>`);
    const rows = doc.querySelectorAll('tr.bs-table-data-row');
    expect(rows).toHaveLength(1);
    const count = (rows[0] as Element).getElementsByTagName('*').length + 1;
    expect(count).toBeGreaterThanOrEqual(80);
    expect(count).toBeLessThanOrEqual(120);
  });

  it('contains the structures the masking selectors act on (media, text, attributes)', () => {
    const row = parse(`<table><tbody>${buildRow(3)}</tbody></table>`);
    expect(row.querySelectorAll('img').length).toBe(DEFAULT_ROW_SHAPE.integrationItems);
    expect(row.querySelectorAll('rect.bar')).toHaveLength(DEFAULT_ROW_SHAPE.bars);
    expect(row.querySelectorAll('span.label')).toHaveLength(DEFAULT_ROW_SHAPE.labels);
    expect(row.querySelectorAll('div.bs-menu-item')).toHaveLength(DEFAULT_ROW_SHAPE.menuItems);
    expect(row.querySelector('a.issue-title')?.getAttribute('title')).toBe(`${SECRET_MARKER}3`);
    expect(row.body.textContent).toContain(`${SECRET_MARKER}3 `);
  });

  it('honours a custom shape', () => {
    const shape = { bars: 1, integrationItems: 0, menuItems: 0, labels: 0 };
    const doc = parse(`<table><tbody>${buildRow(0, shape)}</tbody></table>`);
    expect(doc.querySelectorAll('rect.bar')).toHaveLength(1);
    expect(doc.querySelectorAll('img')).toHaveLength(0);
    expect(doc.querySelectorAll('div.bs-menu-item')).toHaveLength(0);
    expect(doc.querySelectorAll('span.label')).toHaveLength(0);
  });

  it('is deterministic and gives every row distinct text', () => {
    expect(buildRows(5)).toBe(buildRows(5));
    expect(buildRow(1)).not.toBe(buildRow(2));
    const doc = parse(`<table><tbody>${buildRows(3, 10)}</tbody></table>`);
    const ids = [...doc.querySelectorAll('tr.bs-table-data-row')].map((r) =>
      r.getAttribute('data-id'),
    );
    expect(ids).toEqual(['10', '11', '12']);
  });

  it('builds a page with the unmasked control and the requested number of rows', () => {
    const doc = parse(buildPage(4));
    expect(doc.querySelectorAll('#rows > tr.bs-table-data-row')).toHaveLength(4);
    const control = doc.getElementById('control');
    expect(control?.className).toBe('bugsee-unmask');
    expect(control?.textContent).toBe(CONTROL_TEXT);
  });

  it('reaches ~50k elements at 500 rows', () => {
    const doc = parse(buildPage(500));
    const elements = doc.getElementsByTagName('*').length;
    expect(elements).toBeGreaterThan(45_000);
    expect(elements).toBeLessThan(60_000);
  });
});

describe('summarize', () => {
  it('takes the middle value for an odd count', () => {
    expect(summarize([5, 1, 3])).toEqual({ n: 3, min: 1, median: 3, p95: 5, max: 5 });
  });

  it('averages the middle two for an even count', () => {
    expect(summarize([4, 1, 3, 2]).median).toBe(2.5);
  });

  it('uses nearest-rank p95, not an interpolated value', () => {
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(summarize(values).p95).toBe(19);
    expect(summarize(Array.from({ length: 10 }, (_, i) => i + 1)).p95).toBe(10);
  });

  it('handles a single value and does not mutate its input', () => {
    const input = [9];
    expect(summarize(input)).toEqual({ n: 1, min: 9, median: 9, p95: 9, max: 9 });
    const unsorted = [3, 1, 2];
    summarize(unsorted);
    expect(unsorted).toEqual([3, 1, 2]);
  });

  it('rejects an empty sample', () => {
    expect(() => summarize([])).toThrow('no values');
  });
});

describe('fmt', () => {
  it('rounds to the requested precision', () => {
    expect(fmt(1.2345)).toBe('1.2');
    expect(fmt(1.2355, 2)).toBe('1.24');
    expect(fmt(7, 0)).toBe('7');
  });
});

describe('invalidReasons', () => {
  const phase = { ms: 1, longTaskMs: 0, maxTaskMs: 0, longTasks: 0, bytes: 1, events: 2 };
  const valid = (): RunResult => ({
    mode: 'raw',
    nodes: 10,
    elements: 5,
    start: phase,
    checkout: phase,
    mutation: {
      ...phase,
      events: 1,
      appendMs: 1,
      addedRows: 500,
      addedNodes: 68_000,
      stormed: false,
    },
    errors: [],
    leaked: false,
    controlSeen: true,
  });

  it('accepts a whole, masked run', () => {
    expect(invalidReasons(valid(), 500)).toEqual([]);
  });

  it('rejects a masking leak', () => {
    expect(invalidReasons({ ...valid(), leaked: true }, 500)).toEqual([
      expect.stringContaining('masking failed'),
    ]);
  });

  it('rejects an unrecorded control', () => {
    expect(invalidReasons({ ...valid(), controlSeen: false }, 500)).toEqual([
      expect.stringContaining('control'),
    ]);
  });

  it('rejects a batch that is not exactly the expected rows, too few or too many', () => {
    for (const addedRows of [0, 499, 501]) {
      const run = valid();
      run.mutation.addedRows = addedRows;
      expect(invalidReasons(run, 500)).toEqual([
        expect.stringContaining(`reported ${addedRows} added rows, expected 500`),
      ]);
    }
  });

  it('rejects a snapshot phase that emitted no Meta + FullSnapshot, each phase separately', () => {
    for (const name of ['start', 'checkout'] as const) {
      const run = valid();
      run[name] = { ...phase, events: 0 };
      expect(invalidReasons(run, 500)).toEqual([
        expect.stringContaining(`the ${name} phase emitted 0`),
      ]);
    }
    const one = valid();
    one.checkout = { ...phase, events: 1 };
    expect(invalidReasons(one, 500)).toHaveLength(1);
  });

  it('rejects recorder errors and lists them', () => {
    expect(invalidReasons({ ...valid(), errors: ['a', 'b'] }, 500)).toEqual([
      expect.stringContaining('a | b'),
    ]);
  });

  it('reports every reason at once', () => {
    expect(invalidReasons({ ...valid(), leaked: true, controlSeen: false }, 500)).toHaveLength(2);
  });
});
