import { describe, expect, it } from 'vitest';
import type { DependencyEntry } from './collect';
import { buildDependenciesPayload, DEPENDENCIES_SCHEMA_VERSION } from './payload';

const entry = (over: Partial<DependencyEntry>): DependencyEntry => ({
  id: 'library::a',
  group: '',
  name: 'a',
  version: '1.0.0',
  direct: false,
  type: 'library',
  ecosystem: 'npm',
  ...over,
});

describe('buildDependenciesPayload', () => {
  const now = new Date('2026-03-04T05:06:07.089Z');

  it('rolls the entries up and carries the same comparability fingerprint in both documents', () => {
    const { sidecar, summary } = buildDependenciesPayload(
      {
        entries: [
          entry({ id: 'library::a', direct: true }),
          entry({ id: 'project::p', type: 'project', direct: true }),
          entry({ id: 'file::f', type: 'file' }),
          entry({ id: 'library::b' }),
        ],
        truncated: true,
      },
      { scope: 'all', maxCount: 4 },
      now,
    );
    expect(sidecar.schema_version).toBe(1);
    expect(DEPENDENCIES_SCHEMA_VERSION).toBe(1);
    expect(sidecar.truncated).toBe(true);
    expect(sidecar.collection_config).toEqual({
      scope: 'all',
      include_selected_reason: false,
      max_count: 4,
    });
    expect(sidecar.dependencies).toHaveLength(4);
    expect(summary).toEqual({
      total: 4,
      direct: 2,
      transitive: 2,
      by_type: { library: 2, project: 1, file: 1 },
      truncated: true,
      collected_at: '2026-03-04T05:06:07.089Z',
      collection_config: sidecar.collection_config,
    });
  });

  it('an empty list is a valid, empty payload', () => {
    const { sidecar, summary } = buildDependenciesPayload(
      { entries: [], truncated: false },
      { scope: 'runtime', maxCount: 5000 },
      now,
    );
    expect(sidecar.dependencies).toEqual([]);
    expect(summary).toMatchObject({ total: 0, direct: 0, transitive: 0, truncated: false });
  });
});
