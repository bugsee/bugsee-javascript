// The consumer contract: what the worker will send to OSV for an entry this module emits.
//
// Mirrors `_ext_dep_to_query` in bugsee-worker `builds/vuln_scan_helpers.py` (the vulnerability scan), for the
// npm path. Read from that function, not guessed:
//
//   - only `type == 'library'` is queried (project / file are skipped);
//   - `name` and `version` must be non-empty strings;
//   - `ecosystem` is mapped by `_ECOSYSTEM_MAP` (`'npm' -> 'npm'`); an entry with no mapped ecosystem is skipped;
//   - for every ecosystem except Maven (`group:artifact`) and SwiftURL, `package_name = name` VERBATIM — `group`
//     is ignored. That is why an npm scope stays INSIDE `name` (`@angular/core`) and `group` is empty: OSV's npm
//     package names are the full published name, scope included, so `group: '@angular', name: 'core'` would query
//     a package called `core`.
//
// And the diff identity is `(type, group, name)` (`dependencies_diff._identity`), the same as `id`'s prefix.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DependencyEntry } from './collect';
import { collectBuildDependencies } from './index';

interface OsvQuery {
  package: { name: string; ecosystem: string };
  version: string;
}

/** `_ext_dep_to_query`, npm path (the Maven / SwiftURL branches are not reachable from this module). */
function workerQuery(dep: Record<string, unknown>): OsvQuery | undefined {
  if (dep.type !== 'library') {
    return undefined;
  }
  const { name, version } = dep;
  if (typeof name !== 'string' || name === '' || typeof version !== 'string' || version === '') {
    return undefined;
  }
  const ecosystem =
    typeof dep.ecosystem === 'string'
      ? ({ npm: 'npm' } as Record<string, string>)[dep.ecosystem.toLowerCase()]
      : undefined;
  if (ecosystem === undefined) {
    return undefined;
  }
  return { package: { name, ecosystem }, version };
}

const FIXTURES = join(__dirname, '../../test/fixtures/lockfiles');

describe('what the worker queries OSV with', () => {
  it('an unscoped package is queried by its name and exact version', () => {
    const entry: DependencyEntry = {
      id: 'library::debug',
      group: '',
      name: 'debug',
      version: '4.3.4',
      direct: true,
      type: 'library',
      ecosystem: 'npm',
    };
    expect(workerQuery({ ...entry })).toEqual({
      package: { name: 'debug', ecosystem: 'npm' },
      version: '4.3.4',
    });
  });

  it('a scoped package is queried by its FULL name, scope included (@sindresorhus/is, as @angular/core would be)', async () => {
    const result = await collectBuildDependencies({
      from: join(FIXTURES, 'npm11-single'),
      scope: 'runtime',
      maxCount: 5000,
      env: {},
    });
    if (!result.collected) {
      throw new Error(result.reason);
    }
    const scoped = result.payload.sidecar.dependencies.find((e) => e.name === '@sindresorhus/is');
    expect(scoped).toMatchObject({ group: '', name: '@sindresorhus/is' });
    expect(workerQuery({ ...scoped })).toEqual({
      package: { name: '@sindresorhus/is', ecosystem: 'npm' },
      version: '4.6.0',
    });
  });

  it('every lockfile kind yields the same OSV queries for the registry packages', async () => {
    const queries = async (dir: string, sub = '') => {
      const result = await collectBuildDependencies({
        from: join(FIXTURES, dir, sub),
        scope: 'runtime',
        maxCount: 5000,
        env: {},
      });
      if (!result.collected) {
        throw new Error(`${dir}: ${result.reason}`);
      }
      return result.payload.sidecar.dependencies
        .map((e) => workerQuery({ ...e }))
        .filter((q): q is OsvQuery => q !== undefined)
        .map((q) => `${q.package.ecosystem}:${q.package.name}@${q.version}`)
        .sort();
    };
    const expected = [
      'npm:@sindresorhus/is@4.6.0',
      'npm:ansi-regex@5.0.1',
      'npm:debug@4.3.4',
      'npm:js-tokens@4.0.0',
      'npm:loose-envify@1.4.0',
      'npm:ms@2.1.2',
      'npm:ms@2.1.3',
      'npm:react@18.2.0',
      'npm:use-sync-external-store@1.2.0',
    ];
    for (const dir of [
      'npm6-single',
      'npm7-single',
      'npm11-single',
      'npm11-shrinkwrap',
      'pnpm7-single',
      'pnpm8-single',
      'pnpm9-single',
      'pnpm10-single',
      'yarn1-single',
      'yarn3-single',
      'yarn4-single',
      'bun-single',
    ]) {
      expect(await queries(dir), dir).toEqual(expected);
    }
  });

  it('git, file and project entries are never queried (no ecosystem, or not a library)', async () => {
    const result = await collectBuildDependencies({
      from: join(FIXTURES, 'pnpm9-mono', 'packages/app'),
      scope: 'runtime',
      maxCount: 5000,
      env: {},
    });
    if (!result.collected) {
      throw new Error(result.reason);
    }
    for (const name of ['is-windows', 'local-dir', 'local-tgz', '@fixture/lib', 'linked']) {
      const entry = result.payload.sidecar.dependencies.find((e) => e.name === name);
      expect(entry, name).toBeDefined();
      expect(workerQuery({ ...entry }), name).toBeUndefined();
    }
  });

  it('the diff identity (type, group, name) is the id prefix, and group is never set for npm', async () => {
    const result = await collectBuildDependencies({
      from: join(FIXTURES, 'npm11-single'),
      scope: 'runtime',
      maxCount: 5000,
      env: {},
    });
    if (!result.collected) {
      throw new Error(result.reason);
    }
    for (const e of result.payload.sidecar.dependencies) {
      expect(e.group).toBe('');
      expect(e.id.startsWith(`${e.type}:${e.group}:${e.name}`)).toBe(true);
    }
  });
});
