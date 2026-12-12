// The two wire shapes of the dependency list, matching Android's `DependencyPayloadSerializer`:
//   - `dependencies.json`: `{schema_version: 1, truncated, collection_config, dependencies: [...]}`, the
//     sidecar `bugsee-cli upload build --deps` packs into the build-info bundle (the worker validates
//     `schema_version` and a `dependencies` list, and its diff reads `truncated` + `collection_config`
//     off THIS document);
//   - `dependencies_summary`: the scalar roll-up that rides inline in the registration payload.
import type { CollectedDependencies, DependencyEntry, DependencyScope } from './collect';

/** Bump in lockstep with the worker's `_SUPPORTED_SCHEMA_VERSIONS`. */
export const DEPENDENCIES_SCHEMA_VERSION = 1;

/** The worker/diff comparability fingerprint: how this list was collected. */
export interface CollectionConfig {
  scope: DependencyScope;
  include_selected_reason: boolean;
  max_count: number;
}

export interface DependenciesSummary {
  total: number;
  direct: number;
  transitive: number;
  by_type: { library: number; project: number; file: number };
  truncated: boolean;
  /** ISO-8601 UTC with milliseconds and a trailing `Z`, i.e. `Date#toISOString()`. */
  collected_at: string;
  collection_config: CollectionConfig;
}

export interface DependenciesSidecar {
  schema_version: number;
  truncated: boolean;
  collection_config: CollectionConfig;
  dependencies: DependencyEntry[];
}

export interface DependenciesPayload {
  sidecar: DependenciesSidecar;
  summary: DependenciesSummary;
}

export function buildDependenciesPayload(
  collected: Pick<CollectedDependencies, 'entries' | 'truncated'>,
  config: { scope: DependencyScope; maxCount: number },
  now: Date,
): DependenciesPayload {
  const collection_config: CollectionConfig = {
    scope: config.scope,
    // npm has no selection-reason concept (Gradle's "why this version"), so it is never collected.
    include_selected_reason: false,
    max_count: config.maxCount,
  };
  const { entries, truncated } = collected;
  const direct = entries.filter((entry) => entry.direct).length;
  return {
    sidecar: {
      schema_version: DEPENDENCIES_SCHEMA_VERSION,
      truncated,
      collection_config,
      dependencies: entries,
    },
    summary: {
      total: entries.length,
      direct,
      transitive: entries.length - direct,
      by_type: {
        library: entries.filter((entry) => entry.type === 'library').length,
        project: entries.filter((entry) => entry.type === 'project').length,
        file: entries.filter((entry) => entry.type === 'file').length,
      },
      truncated,
      collected_at: now.toISOString(),
      collection_config,
    },
  };
}
