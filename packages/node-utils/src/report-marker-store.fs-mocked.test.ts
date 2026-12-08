import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyMarkerKey } from '@bugsee/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { remove, writeFileAtomic, writeFileSecure } from './fs-storage';
import { createNodeReportMarkerStore } from './report-marker-store';

// What a real filesystem cannot be made to do on demand: a `remove` that throws (`rmSync` with `force` still throws EBUSY, EPERM), and
// a write torn by a crash (observable only as which primitive wrote the file).
vi.mock('./fs-storage', async (importOriginal) => {
  const real = await importOriginal<typeof import('./fs-storage')>();
  return {
    ...real,
    remove: vi.fn(real.remove),
    writeFileAtomic: vi.fn(real.writeFileAtomic),
    writeFileSecure: vi.fn(real.writeFileSecure),
  };
});

const legacy = {
  generation: 1,
  request: {
    id: 'order:42',
    source: { type: 'crash' },
    report: {
      id: 'order:42',
      type: 'crash',
      severity: 'high',
      labels: [],
      attributes: {},
      signatures: [],
    },
  },
  attributes: {},
  userIdentifier: null,
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bugsee-marker-fsmock-'));
  vi.clearAllMocks();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('an old file that cannot be removed after its copy is written: told, listed once, removed with the copy', () => {
  writeFileSync(join(root, 'order:42.marker'), JSON.stringify(legacy));
  const busy = new Error('EBUSY');
  vi.mocked(remove).mockImplementationOnce(() => {
    throw busy;
  });
  const onError = vi.fn();
  const store = createNodeReportMarkerStore(root, onError);
  const key = legacyMarkerKey('order:42');
  expect(store.list().map((m) => m.request.id)).toEqual([key]);
  expect(onError.mock.calls).toEqual([[busy]]);
  expect(readdirSync(root).sort()).toEqual([`${key}.marker`, 'order:42.marker'].sort());
  store.remove(key);
  expect(readdirSync(root)).toEqual([]);
});

// A crash inside the write must leave the old file and NO half-written copy under the new key: a torn copy would be purged as
// unreadable on the next launch while the old one is re-stored again, but a crash after the rename must find a whole one.
it('the re-stored copy is written atomically (temp file + rename), never in place', () => {
  writeFileSync(join(root, 'order:42.marker'), JSON.stringify(legacy));
  const key = legacyMarkerKey('order:42');
  createNodeReportMarkerStore(root).list();
  expect(vi.mocked(writeFileAtomic).mock.calls.map(([path]) => path)).toEqual([
    join(root, `${key}.marker`),
  ]);
  expect(writeFileSecure).not.toHaveBeenCalled();
});
